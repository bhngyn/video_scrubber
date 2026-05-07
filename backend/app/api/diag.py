"""Diagnostic API. All endpoints under /api/_diag/*. Read-only unless noted.

Gated by ``settings.enable_diagnostics``. Lets the developer (and Claude
debugging at one remove) inspect the running stack without writing ad-hoc
scripts. See plan section "Diagnostic API + observability" for the full design.
"""
from __future__ import annotations

import os
import platform
import re
import shutil
import socket
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import Settings, get_settings
from video_explorer_common.db.models import (
    Incident,
    JobKind,
    JobStatus,
    Marker,
    ProcessingJob,
    SyncGroup,
    SyncMember,
    Video,
)
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger
from video_explorer_common.storage import (
    derived_dir,
    job_log_path,
    motion_path,
    proxy_path,
    public_url_for,
    thumbs_manifest_path,
    thumbs_sprite_path,
    waveform_path,
)

from app.api._env_file import read_key as _env_read_key, write_key as _env_write_key
from app.services import sse_buffer

router = APIRouter(prefix="/_diag", tags=["diagnostics"])
log = get_logger("backend.diag")

_STARTED_AT = datetime.now(timezone.utc)

_TABLE_WHITELIST: dict[str, type] = {
    "incidents": Incident,
    "videos": Video,
    "processing_jobs": ProcessingJob,
    "markers": Marker,
    "sync_groups": SyncGroup,
    "sync_members": SyncMember,
}


def _ensure_enabled(settings: Settings = Depends(get_settings)) -> Settings:
    if not settings.enable_diagnostics:
        raise HTTPException(status_code=404, detail="Diagnostics disabled")
    return settings


def _probe_path(p: Path) -> dict[str, Any]:
    info: dict[str, Any] = {"path": str(p), "exists": p.exists()}
    if p.exists():
        try:
            info["readable"] = os.access(p, os.R_OK)
            info["writable"] = os.access(p, os.W_OK)
            info["is_dir"] = p.is_dir()
        except OSError as e:
            info["error"] = str(e)
    return info


def _ffmpeg_version() -> str | None:
    if not shutil.which("ffmpeg"):
        return None
    try:
        out = subprocess.run(
            ["ffmpeg", "-version"], capture_output=True, text=True, timeout=2
        )
        first = out.stdout.splitlines()[0] if out.stdout else ""
        return first or None
    except (subprocess.TimeoutExpired, FileNotFoundError):
        return None


@router.get("/health/full")
async def health_full(
    settings: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    # DB ping + WAL pragmas
    db_info: dict[str, Any] = {}
    try:
        t0 = datetime.now(timezone.utc)
        result = await session.execute(text("PRAGMA journal_mode"))
        journal = result.scalar()
        result = await session.execute(text("PRAGMA busy_timeout"))
        busy = result.scalar()
        await session.execute(text("SELECT 1"))
        latency_ms = (datetime.now(timezone.utc) - t0).total_seconds() * 1000
        db_info = {
            "ok": True,
            "journal_mode": journal,
            "busy_timeout": busy,
            "latency_ms": round(latency_ms, 2),
        }
    except Exception as exc:  # noqa: BLE001
        db_info = {"ok": False, "error": str(exc)}

    # Per-table row counts (best effort)
    counts: dict[str, int] = {}
    try:
        for name, model in _TABLE_WHITELIST.items():
            res = await session.execute(select(func.count()).select_from(model))
            counts[name] = int(res.scalar_one())
    except Exception as exc:  # noqa: BLE001
        counts["_error"] = str(exc)  # type: ignore[assignment]

    # Per-job-status counts
    job_status_counts: dict[str, int] = {}
    try:
        res = await session.execute(
            select(ProcessingJob.status, func.count()).group_by(ProcessingJob.status)
        )
        for status, n in res.all():
            job_status_counts[str(status.value if hasattr(status, "value") else status)] = int(n)
    except Exception as exc:  # noqa: BLE001
        job_status_counts["_error"] = str(exc)  # type: ignore[assignment]

    # Disk free
    try:
        usage = shutil.disk_usage(settings.data_root)
        disk = {
            "total_gb": round(usage.total / 1e9, 2),
            "used_gb": round(usage.used / 1e9, 2),
            "free_gb": round(usage.free / 1e9, 2),
        }
    except OSError as exc:
        disk = {"error": str(exc)}

    return {
        "ok": db_info.get("ok", False),
        "container": settings.container_role,
        "hostname": socket.gethostname(),
        "python": platform.python_version(),
        "started_at": _STARTED_AT.isoformat(),
        "now": datetime.now(timezone.utc).isoformat(),
        "ffmpeg_version": _ffmpeg_version(),
        "paths": {
            "data_root": _probe_path(settings.data_root),
            "incidents_dir": _probe_path(settings.incidents_dir),
            "log_dir": _probe_path(settings.log_dir),
            "test_videos_root": _probe_path(settings.test_videos_root),
            "db_path": _probe_path(settings.db_path),
        },
        "db": db_info,
        "table_row_counts": counts,
        "job_status_counts": job_status_counts,
        "disk": disk,
    }


@router.get("/config")
async def config(settings: Settings = Depends(_ensure_enabled)) -> dict[str, Any]:
    return {
        "container_role": settings.container_role,
        "log_level": settings.log_level,
        "data_root": str(settings.data_root),
        "proxy_data_root": (
            str(settings.proxy_data_root) if settings.proxy_data_root else None
        ),
        "proxy_data_root_resolved": str(settings.proxy_data_root_resolved),
        "test_videos_root": str(settings.test_videos_root),
        "db_path": str(settings.db_path),
        "investigator_name": settings.investigator_name,
        "enable_diagnostics": settings.enable_diagnostics,
        "dev_ingest_from_path": settings.dev_ingest_from_path,
        "worker_max_concurrency": settings.worker_max_concurrency,
        "resolved_concurrency": settings.resolved_concurrency(),
        "proxy_max_concurrency": settings.proxy_max_concurrency,
        "resolved_proxy_concurrency": settings.resolved_proxy_concurrency(),
        "proxy_x264_preset": settings.proxy_x264_preset,
    }


@router.get("/db/recent")
async def db_recent(
    table: str = Query(..., description="Whitelisted table name"),
    limit: int = Query(50, ge=1, le=500),
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    model = _TABLE_WHITELIST.get(table)
    if model is None:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown table. Allowed: {sorted(_TABLE_WHITELIST.keys())}",
        )
    # Order by created_at if present, else id
    order_col = getattr(model, "created_at", None) or getattr(model, "id", None)
    stmt = select(model).order_by(order_col.desc()).limit(limit)
    res = await session.execute(stmt)
    rows = res.scalars().all()

    def _row_to_dict(obj: Any) -> dict[str, Any]:
        out = {}
        for col in obj.__table__.columns:
            val = getattr(obj, col.name)
            if hasattr(val, "isoformat"):
                val = val.isoformat()
            elif hasattr(val, "value"):  # enum
                val = val.value
            out[col.name] = val
        return out

    return {"table": table, "count": len(rows), "rows": [_row_to_dict(r) for r in rows]}


# ---------------------------------------------------------------------------
# M3 additions: jobs + files
# ---------------------------------------------------------------------------


def _job_to_dict(job: ProcessingJob) -> dict[str, Any]:
    # SQLite drops tz info on round-trip; normalise so deltas don't blow up.
    def _aware(dt):
        if dt is None:
            return None
        if dt.tzinfo is None:
            return dt.replace(tzinfo=timezone.utc)
        return dt

    started = _aware(job.started_at)
    finished = _aware(job.finished_at)
    duration_ms = (
        int((finished - started).total_seconds() * 1000)
        if (started and finished)
        else None
    )
    return {
        "id": job.id,
        "video_id": job.video_id,
        "kind": job.kind.value if hasattr(job.kind, "value") else job.kind,
        "status": job.status.value if hasattr(job.status, "value") else job.status,
        "progress": job.progress,
        "error": job.error,
        "attempts": job.attempts,
        "worker_id": job.worker_id,
        "claimed_at": _aware(job.claimed_at).isoformat() if job.claimed_at else None,
        "started_at": started.isoformat() if started else None,
        "finished_at": finished.isoformat() if finished else None,
        "created_at": _aware(job.created_at).isoformat(),
        "duration_ms": duration_ms,
    }


@router.get("/jobs")
async def diag_jobs(
    status: str | None = Query(None),
    kind: str | None = Query(None),
    video_id: str | None = Query(None),
    limit: int = Query(50, ge=1, le=500),
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    stmt = select(ProcessingJob).order_by(ProcessingJob.id.desc()).limit(limit)
    if status:
        stmt = stmt.where(ProcessingJob.status == status)
    if kind:
        stmt = stmt.where(ProcessingJob.kind == kind)
    if video_id:
        stmt = stmt.where(ProcessingJob.video_id == video_id)
    res = await session.execute(stmt)
    jobs = res.scalars().all()
    return {"count": len(jobs), "jobs": [_job_to_dict(j) for j in jobs]}


@router.get("/jobs/{job_id}")
async def diag_job_detail(
    job_id: int,
    log_tail_lines: int = Query(200, ge=0, le=2000),
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    job = await session.get(ProcessingJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    log_path = job_log_path(job_id)
    log_lines: list[str] = []
    if log_path.exists() and log_tail_lines > 0:
        try:
            with log_path.open("r", encoding="utf-8", errors="replace") as fh:
                # Cheap tail — read last ~256 KB then split.
                fh.seek(0, os.SEEK_END)
                size = fh.tell()
                fh.seek(max(0, size - 256 * 1024), os.SEEK_SET)
                tail = fh.read()
                log_lines = tail.splitlines()[-log_tail_lines:]
        except OSError as exc:
            log_lines = [f"<unable to read log: {exc}>"]

    return {
        "job": _job_to_dict(job),
        "log_path": str(log_path),
        "log_exists": log_path.exists(),
        "log_size_bytes": log_path.stat().st_size if log_path.exists() else 0,
        "log_tail": log_lines,
    }


@router.post("/jobs/{job_id}/requeue")
async def diag_job_requeue(
    job_id: int,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    job = await session.get(ProcessingJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    # Reject only finalized success — restarting a `ready` job would clobber
    # derived files that downstream jobs depend on. `pending` is allowed so
    # the UI affordance stays predictable: clicking Restart on a video whose
    # work is queued behind longer videos resets the row (attempts → 0) so
    # the worker treats it as fresh.
    if job.status == JobStatus.ready:
        raise HTTPException(
            status_code=409,
            detail="Cannot requeue a ready job; delete and re-ingest instead.",
        )
    job.status = JobStatus.pending
    job.error = None
    job.progress = 0
    job.worker_id = None
    job.claimed_at = None
    job.started_at = None
    job.finished_at = None
    # Reset attempts so a hard-restart is meaningful (otherwise a job already
    # near MAX_JOB_ATTEMPTS would re-fail on the next cycle).
    job.attempts = 0
    await session.commit()
    await session.refresh(job)
    return {"ok": True, "job": _job_to_dict(job)}


# The worker enqueues jobs in stages: hash + probe at registration; the
# post-probe fan-out (proxy + waveforms + thumbs + motion) once probe is
# ready; phash once thumbs_1s is ready; vision once proxy is ready. Restart
# mirrors that staging so we don't enqueue a vision job that fires the
# moment a host vision worker polls and fails because the proxy hasn't
# finished encoding yet.
_BASE_JOB_KINDS: tuple[JobKind, ...] = (JobKind.hash, JobKind.probe)
_POST_PROBE_JOB_KINDS: tuple[JobKind, ...] = (
    JobKind.proxy,
    JobKind.waveform_1s,
    JobKind.thumbs_1s,
    JobKind.waveform_100ms,
    JobKind.waveform_10ms,
    JobKind.thumbs_5f,
    JobKind.motion,
)
_POST_THUMBS_JOB_KINDS: tuple[JobKind, ...] = (JobKind.phash,)
_POST_PROXY_JOB_KINDS: tuple[JobKind, ...] = (JobKind.vision,)


@router.post("/videos/{video_id}/restart-ingest")
async def diag_video_restart_ingest(
    video_id: str,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    """Force-restart the ingest pipeline for a video.

    Two failure modes this recovers from:
      1. Stuck jobs (failed / processing too long / stale claim): reset to
         pending so the worker re-claims them.
      2. Missing job rows (DB corruption mid-ingest can leave a video with
         only `hash`+`probe`, never enqueueing the post-probe fan-out): create
         the missing rows so the worker has something to do.

    `ready` rows are left alone — restarting them would invalidate derived
    files that downstream jobs depend on. To genuinely re-ingest a ready
    video, delete it and re-register.
    """
    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")

    existing = (
        await session.execute(
            select(ProcessingJob).where(ProcessingJob.video_id == video_id)
        )
    ).scalars().all()
    by_kind = {j.kind: j for j in existing}

    # A "ready" probe row is normally untouchable, but DB corruption mid-ingest
    # can leave it ready while the Video row never received fps/duration —
    # downstream jobs then all fail with "probe metadata missing fps/duration".
    # Detect that and force a probe re-run so the metadata gets backfilled.
    metadata_incomplete = video.fps is None or video.duration_seconds is None
    force_rerun: set[JobKind] = set()
    if metadata_incomplete and JobKind.probe in by_kind:
        force_rerun.add(JobKind.probe)

    # Don't requeue downstream jobs whose dependency isn't ready — they'd just
    # fail again before the worker re-runs the upstream. Vision is the worst
    # offender: a host vision worker grabs it within seconds and reports
    # "proxy missing" before the proxy job has even been claimed.
    probe_ready = (
        JobKind.probe in by_kind
        and by_kind[JobKind.probe].status == JobStatus.ready
        and not metadata_incomplete
    )
    proxy_ready = (
        JobKind.proxy in by_kind
        and by_kind[JobKind.proxy].status == JobStatus.ready
    )
    thumbs1s_ready = (
        JobKind.thumbs_1s in by_kind
        and by_kind[JobKind.thumbs_1s].status == JobStatus.ready
    )

    def _dependency_satisfied(kind: JobKind) -> bool:
        if kind in _BASE_JOB_KINDS:
            return True
        if kind in _POST_PROBE_JOB_KINDS:
            return probe_ready
        if kind in _POST_THUMBS_JOB_KINDS:
            return thumbs1s_ready
        if kind in _POST_PROXY_JOB_KINDS:
            return proxy_ready
        return True

    requeued = 0
    deferred: list[str] = []
    dropped: list[str] = []
    for j in existing:
        if j.status == JobStatus.ready and j.kind not in force_rerun:
            continue
        if not _dependency_satisfied(j.kind):
            # Dependency isn't ready yet (typically vision before proxy).
            # If the row is `failed`, drop it — the worker's post-* enqueue
            # uses INSERT WHERE NOT EXISTS, so a stale failed row would
            # block the row recreation forever. Otherwise leave it as
            # pending/processing and let nature take its course.
            if j.status == JobStatus.failed:
                await session.delete(j)
                dropped.append(j.kind.value)
            else:
                deferred.append(j.kind.value)
            continue
        j.status = JobStatus.pending
        j.error = None
        j.progress = 0
        j.worker_id = None
        j.claimed_at = None
        j.started_at = None
        j.finished_at = None
        j.attempts = 0
        requeued += 1

    # Create missing rows ONLY for kinds whose upstream is satisfied. The
    # worker's _enqueue_post_probe / _enqueue_post_proxy backfills handle
    # the rest as those upstreams complete.
    candidate_kinds: list[JobKind] = list(_BASE_JOB_KINDS)
    if probe_ready:
        candidate_kinds.extend(_POST_PROBE_JOB_KINDS)
    if thumbs1s_ready:
        candidate_kinds.extend(_POST_THUMBS_JOB_KINDS)
    if proxy_ready:
        candidate_kinds.extend(_POST_PROXY_JOB_KINDS)

    created: list[str] = []
    for kind in candidate_kinds:
        if kind in by_kind:
            continue
        session.add(ProcessingJob(video_id=video_id, kind=kind))
        created.append(kind.value)

    await session.commit()
    return {
        "ok": True,
        "video_id": video_id,
        "requeued": requeued,
        "created": created,
        "deferred": deferred,
        "dropped": dropped,
    }


@router.get("/videos/{video_id}/files")
async def diag_video_files(
    video_id: str,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")

    inc = video.incident_id
    expected: list[tuple[str, Path]] = [
        ("proxy", proxy_path(inc, video_id)),
        ("waveform_1s", waveform_path(inc, video_id, "1s")),
        ("waveform_100ms", waveform_path(inc, video_id, "100ms")),
        ("waveform_10ms", waveform_path(inc, video_id, "10ms")),
        ("thumbs_1s_sprite", thumbs_sprite_path(inc, video_id, "1s")),
        ("thumbs_1s_manifest", thumbs_manifest_path(inc, video_id, "1s")),
        ("thumbs_5f_sprite", thumbs_sprite_path(inc, video_id, "5f")),
        ("thumbs_5f_manifest", thumbs_manifest_path(inc, video_id, "5f")),
        ("motion", motion_path(inc, video_id)),
    ]
    derived: list[dict[str, Any]] = []
    for label, p in expected:
        info: dict[str, Any] = {"label": label, "path": str(p), "exists": p.exists()}
        if p.exists():
            stat = p.stat()
            info["size_bytes"] = stat.st_size
            info["mtime"] = stat.st_mtime
            info["public_url"] = public_url_for(p)
        derived.append(info)

    original = Path(video.original_path)
    original_info: dict[str, Any] = {
        "path": str(original),
        "exists": original.exists(),
        "stored_hash": video.original_hash,
    }
    if original.exists():
        stat = original.stat()
        original_info["size_bytes"] = stat.st_size
        original_info["mtime"] = stat.st_mtime

    derived_root = derived_dir(inc, video_id)
    return {
        "video_id": video_id,
        "incident_id": inc,
        "original": original_info,
        "derived_dir": str(derived_root),
        "derived_dir_exists": derived_root.exists(),
        "derived_assets": derived,
    }


@router.get("/sse/recent")
async def diag_sse_recent(
    video_id: str = Query(..., description="Video UUID to inspect."),
    n: int = Query(100, ge=1, le=500),
    _: Settings = Depends(_ensure_enabled),
) -> dict[str, Any]:
    return {"video_id": video_id, "events": sse_buffer.recent(video_id, n=n)}


@router.get("/incidents/{incident_id}/export-preview")
async def diag_export_preview(
    incident_id: str,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
):
    """Render the Premiere XML without writing a file. For dev diffing."""
    from fastapi.responses import Response

    from app.api.export import _build_payload

    body = await _build_payload(session, incident_id)
    return Response(content=body, media_type="text/xml")


# ---------------------------------------------------------------------------
# Storage stats + proxy nuke (reclaim disk on demand — one button in the UI)
# ---------------------------------------------------------------------------


@router.get("/storage")
async def diag_storage(
    session: AsyncSession = Depends(async_session),
    _: Settings = Depends(_ensure_enabled),
) -> dict[str, Any]:
    """Aggregate proxy storage stats. Drives the button label in /settings."""
    videos = (await session.execute(select(Video))).scalars().all()
    proxy_bytes = 0
    proxies_present = 0
    for v in videos:
        p = proxy_path(v.incident_id, v.id)
        try:
            if p.exists():
                proxy_bytes += p.stat().st_size
                proxies_present += 1
        except OSError:
            pass
    return {
        "videos": len(videos),
        "proxies_present": proxies_present,
        "proxy_bytes_total": proxy_bytes,
    }


@router.delete("/proxies")
async def diag_purge_all_proxies(
    session: AsyncSession = Depends(async_session),
    _: Settings = Depends(_ensure_enabled),
) -> dict[str, Any]:
    """Delete every proxy.mp4 (+ any proxy.partial.mp4) and drop every proxy
    ProcessingJob row so the worker won't auto-regenerate. Per-video
    regeneration is via ``POST /videos/{id}/proxy/regenerate``.
    """
    videos = (await session.execute(select(Video))).scalars().all()

    bytes_reclaimed = 0
    files_removed = 0
    for v in videos:
        target = proxy_path(v.incident_id, v.id)
        partial = target.parent / "proxy.partial.mp4"
        for path in (target, partial):
            try:
                if path.exists():
                    bytes_reclaimed += path.stat().st_size
                    path.unlink()
                    files_removed += 1
            except OSError as exc:
                log.warning(
                    "proxy_nuke_unlink_failed",
                    path=str(path),
                    video_id=v.id,
                    error=str(exc),
                )

    res = await session.execute(
        delete(ProcessingJob).where(ProcessingJob.kind == JobKind.proxy)
    )
    rows_deleted = res.rowcount or 0
    await session.commit()

    log.info(
        "proxies_nuked",
        files_removed=files_removed,
        bytes_reclaimed=bytes_reclaimed,
        rows_deleted=rows_deleted,
    )
    return {
        "ok": True,
        "files_removed": files_removed,
        "bytes_reclaimed": bytes_reclaimed,
        "jobs_dropped": rows_deleted,
    }


@router.post("/videos/{video_id}/proxy/regenerate")
async def diag_regenerate_video_proxy(
    video_id: str,
    force: bool = Query(False, description="Drop existing proxy job + file before re-enqueueing."),
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")

    existing = (
        await session.execute(
            select(ProcessingJob).where(
                ProcessingJob.video_id == video_id,
                ProcessingJob.kind == JobKind.proxy,
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        if not force:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Proxy job already exists with status={existing.status.value}. "
                    "Pass ?force=true to drop it and re-encode from scratch."
                ),
            )
        # User asked to force a re-encode. Drop the old job row + the on-disk
        # proxy so the new job starts from a clean slate. The next worker pick
        # writes proxy.partial.mp4 and atomically replaces, so we don't need to
        # worry about a race with playback — the old file just disappears for
        # the duration of the encode.
        await session.delete(existing)
        proxy_file = proxy_path(video.incident_id, video.id)
        try:
            proxy_file.unlink(missing_ok=True)
        except OSError as exc:
            log.warning(
                "proxy_force_regen_unlink_failed",
                video_id=video_id,
                path=str(proxy_file),
                error=str(exc),
            )

    job = ProcessingJob(
        video_id=video_id,
        kind=JobKind.proxy,
        status=JobStatus.pending,
        progress=0,
        attempts=0,
    )
    session.add(job)
    await session.commit()
    await session.refresh(job)
    log.info("proxy_regenerate_enqueued", video_id=video_id, job_id=job.id, force=force)
    return {"ok": True, "job": _job_to_dict(job)}


# ---------------------------------------------------------------------------
# Proxy data-root config — read + change PROXY_DATA_ROOT in the host's .env
# without making the user open a terminal. The Docker bind-mount means the
# new value only takes effect after `docker compose up -d`; the GET surfaces
# enough info that the UI can detect when the restart has happened and the
# new mount is healthy.
# ---------------------------------------------------------------------------


# Inside the container the proxy bind-mount is always /proxy-data; the host
# path that feeds it is what we let the user change.
_PROXY_MOUNT_IN_CONTAINER = Path("/proxy-data")
# Conservative bound on user-supplied path — long enough for any plausible
# /Volumes/... target, short enough to keep a malformed value from blowing
# out the .env file.
_PATH_MAX_LEN = 1024
# Anything outside this character class is rejected. Forbids shell
# metacharacters and control bytes; allows common drive-mount path
# characters on macOS/Linux (spaces, dots, dashes, parens, slashes).
_PROXY_PATH_RE = re.compile(r"^[A-Za-z0-9 _\-./()]+$")


class ProxyDataRootUpdate(BaseModel):
    path: str | None = Field(
        default=None,
        description=(
            "Absolute host path for proxy storage. Pass null/empty to clear "
            "(reverts to the default — proxies live next to data_root)."
        ),
    )


def _env_path() -> Path:
    """Where the bind-mounted host `.env` file lives inside this container.

    Set via volume mount in docker-compose.yml; we don't rely on a settings
    field because this is purely a backend-internal detail.
    """
    return Path("/app/.env")


def _validate_proxy_path(raw: str) -> str:
    """Trim + sanity-check a user-supplied host path for PROXY_DATA_ROOT.

    Backend can't see the host filesystem so we validate syntax only:
    absolute path, reasonable length, no shell metacharacters. The actual
    "does the directory exist" check happens after restart via the GET
    endpoint's mount-health probe.
    """
    s = raw.strip()
    if not s:
        raise HTTPException(status_code=400, detail="Path is empty.")
    if len(s) > _PATH_MAX_LEN:
        raise HTTPException(
            status_code=400,
            detail=f"Path is too long (>{_PATH_MAX_LEN} chars).",
        )
    if not s.startswith("/"):
        raise HTTPException(
            status_code=400,
            detail="Path must be absolute (start with '/').",
        )
    if not _PROXY_PATH_RE.match(s):
        raise HTTPException(
            status_code=400,
            detail=(
                "Path contains disallowed characters. Use only letters, "
                "digits, spaces, dots, dashes, underscores, parentheses, "
                "and forward slashes."
            ),
        )
    return s


def _probe_proxy_mount_health() -> dict[str, Any]:
    """Write + delete a hidden file under /proxy-data to confirm the bind
    mount is real and writable. The settings UI uses this to detect "user
    changed the path but never restarted" or "drive disconnected" states.
    """
    mount = _PROXY_MOUNT_IN_CONTAINER
    info: dict[str, Any] = {
        "mount_appears_healthy": False,
        "exists": mount.exists(),
        "writable": False,
    }
    if not mount.exists():
        info["error"] = "Mount point /proxy-data does not exist in container."
        return info

    probe = mount / ".video-explorer-health-check"
    try:
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
        info["writable"] = True
        info["mount_appears_healthy"] = True
    except OSError as exc:
        info["error"] = f"Cannot write to /proxy-data: {exc}"

    try:
        usage = shutil.disk_usage(mount)
        info["free_bytes"] = int(usage.free)
        info["total_bytes"] = int(usage.total)
    except OSError as exc:
        info["disk_usage_error"] = str(exc)

    return info


@router.get("/proxy-data-root")
async def diag_get_proxy_data_root(
    settings: Settings = Depends(_ensure_enabled),
) -> dict[str, Any]:
    """Surface what `PROXY_DATA_ROOT` is configured to on the host, what
    the in-container mount looks like, and whether it's writable.

    The Settings UI uses this to render the "Storage location" subsection
    and to poll for a successful restart after the user changes the value.
    """
    env_file = _env_path()
    env_value = _env_read_key(env_file, "PROXY_DATA_ROOT")
    return {
        "configured_path": env_value or None,
        "env_file_present": env_file.exists(),
        "effective_path_in_container": str(_PROXY_MOUNT_IN_CONTAINER),
        "mount": _probe_proxy_mount_health(),
        "host_data_root": str(settings.host_data_root) if settings.host_data_root else None,
    }


@router.patch("/proxy-data-root")
async def diag_set_proxy_data_root(
    payload: ProxyDataRootUpdate = Body(...),
    _: Settings = Depends(_ensure_enabled),
) -> dict[str, Any]:
    """Rewrite `PROXY_DATA_ROOT` in the host's `.env` file.

    The container can't restart its own compose stack, so this only
    persists the new value — the user runs `docker compose up -d` to
    apply it. Settings UI surfaces this requirement clearly.
    """
    env_file = _env_path()
    if not env_file.exists():
        raise HTTPException(
            status_code=500,
            detail=(
                "Backend cannot find /app/.env. Ensure the docker-compose "
                "backend service bind-mounts ./.env:/app/.env."
            ),
        )

    if payload.path is None or payload.path.strip() == "":
        # Clearing → reset to default (proxies live next to data_root).
        # Write an empty value rather than deleting the line so the user
        # can see what's happening when they look at .env later.
        _env_write_key(env_file, "PROXY_DATA_ROOT", "")
        log.info("proxy_data_root_cleared")
        new_value: str | None = None
    else:
        validated = _validate_proxy_path(payload.path)
        _env_write_key(env_file, "PROXY_DATA_ROOT", validated)
        log.info("proxy_data_root_updated", path=validated)
        new_value = validated

    return {
        "ok": True,
        "configured_path": new_value,
        "restart_required": True,
        "restart_command": "docker compose up -d",
    }
