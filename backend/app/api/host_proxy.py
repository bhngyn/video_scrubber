"""Internal API for the host-side proxy worker.

Why this exists: ``scripts/proxy_worker_host.py`` runs natively on macOS so
it can use ``h264_videotoolbox``, which is unreachable from inside the
Docker Desktop Linux VM. The earlier design had it open ``incidents.db``
directly via ``sqlite3``. That works on Linux but on macOS+Docker Desktop,
SQLite's ``fcntl`` locks and the WAL ``-shm`` mmap don't propagate across
the virtiofs boundary — two writers (container worker + host worker) can
both think they hold the write lock and corrupt the B-tree. We saw exactly
that ("database disk image is malformed" / "Tree N page M cell K: Rowid
out of order") in 2026-04-28.

This API moves all DB writes back inside the container. The host worker
talks HTTP to the backend; the backend is the sole writer per process
boundary, so SQLite's WAL keeps its invariants.

Trust boundary: nginx binds ``127.0.0.1:7777`` so only local processes can
reach this API. No auth — same posture as ``/api/_diag/*``.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import Settings, get_settings
from video_explorer_common.db.models import (
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    WorkerHeartbeat,
)
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.host_proxy import (
    ClaimRequest,
    ClaimResponse,
    FailedRequest,
    ProgressRequest,
    ReconcileStaleRequest,
    ReconcileStaleResponse,
)


router = APIRouter(prefix="/_internal/host-proxy", tags=["host-proxy"])
log = get_logger("backend.host_proxy")


# Atomic claim. Mirrors ``worker/app/runner.py::_CLAIM_PROXY_SQL`` for proxy
# jobs: same WHERE filter, same ORDER BY (earliest video first, then job
# id). The runner's proxy SQL also includes a kind-priority CASE in its
# ORDER BY, but it's dead weight here — both queries clamp ``kind = 'proxy'``
# in WHERE, so every matching row gets the same CASE value and the term is a
# no-op. We omit it to keep the host-side query smaller and easier to read.
# The two queries MUST stay in lockstep on WHERE-filter and on tie-breaks
# that actually matter (video.created_at, job.id), or batch fairness breaks
# when the host worker is running.
# Mirror of worker/app/runner.py::MAX_JOB_ATTEMPTS — keep in lockstep so the
# in-container worker and the host worker enforce the same retry ceiling.
MAX_JOB_ATTEMPTS = 5

_CLAIM_PROXY_SQL = text(
    """
    UPDATE processing_jobs
       SET status = 'processing',
           attempts = attempts + 1,
           worker_id = :worker_id,
           claimed_at = :now,
           started_at = :now
     WHERE id = (
        SELECT pj.id
          FROM processing_jobs pj
          JOIN videos v ON v.id = pj.video_id
         WHERE pj.status = 'pending'
           AND pj.kind = 'proxy'
           AND pj.attempts < :max_attempts
         ORDER BY v.created_at ASC, pj.id ASC
         LIMIT 1
     )
    RETURNING id
    """
)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _ensure_enabled(settings: Settings = Depends(get_settings)) -> Settings:
    # Reuses the diagnostics gate. The host worker is a developer-tool
    # affordance; if diagnostics are off we want this off too.
    if not settings.enable_diagnostics:
        raise HTTPException(status_code=404, detail="Host-proxy API disabled")
    return settings


def _parse_worker_id(worker_id: str) -> tuple[str, int | None]:
    """Worker IDs are ``host/<hostname>/<pid>`` per scripts/proxy_worker_host.py.

    Returns (host, pid) — host falls back to the raw worker_id if the format
    diverges; pid is None if it can't be parsed.
    """
    parts = worker_id.split("/", 2)
    if len(parts) == 3 and parts[0] == "host":
        host = parts[1] or worker_id
        try:
            pid: int | None = int(parts[2])
        except ValueError:
            pid = None
        return host, pid
    return worker_id, None


async def _touch_heartbeat(session: AsyncSession, worker_id: str) -> None:
    """Upsert a ``worker_kind='proxy'`` heartbeat for this host.

    Called on every ``/claim`` so the host worker shows up as alive in
    ``/api/workers/status`` and the Settings page without needing a
    separate ``/heartbeat`` endpoint — claims happen every few seconds when
    idle, well within the 60s freshness window.
    """
    host, pid = _parse_worker_id(worker_id)
    now = _utcnow()
    existing = await session.execute(
        select(WorkerHeartbeat)
        .where(WorkerHeartbeat.worker_kind == "proxy")
        .where(WorkerHeartbeat.host == host)
    )
    row = existing.scalar_one_or_none()
    info = '{"encoder": "h264_videotoolbox"}'
    if row is None:
        session.add(
            WorkerHeartbeat(
                worker_kind="proxy",
                host=host,
                pid=pid,
                started_at=now,
                last_seen_at=now,
                info=info,
            )
        )
    else:
        row.last_seen_at = now
        if pid is not None:
            row.pid = pid
        row.info = info


@router.post("/reconcile-stale", response_model=ReconcileStaleResponse)
async def reconcile_stale(
    body: ReconcileStaleRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> ReconcileStaleResponse:
    """Reset proxy jobs left in ``processing`` by a previous host-worker run.

    Scoped to ``worker_id LIKE '<prefix>%'`` so we never touch a claim a
    container worker is currently holding.
    """
    res = await session.execute(
        text(
            """
            UPDATE processing_jobs
               SET status='pending',
                   error=COALESCE(error, '') || char(10) || 'reconciled stale host-proxy claim',
                   worker_id=NULL,
                   claimed_at=NULL,
                   started_at=NULL,
                   finished_at=NULL,
                   progress=0
             WHERE status='processing' AND kind='proxy'
               AND worker_id LIKE :prefix
            """
        ),
        {"prefix": f"{body.worker_id_prefix}%"},
    )
    await session.commit()
    return ReconcileStaleResponse(reset=res.rowcount or 0)


@router.post("/claim", response_model=None)
async def claim(
    body: ClaimRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> ClaimResponse | Response:
    await _touch_heartbeat(session, body.worker_id)
    res = await session.execute(
        _CLAIM_PROXY_SQL,
        {
            "worker_id": body.worker_id,
            "now": _utcnow(),
            "max_attempts": MAX_JOB_ATTEMPTS,
        },
    )
    row = res.first()
    if row is None:
        await session.commit()
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    job_id = int(row[0])

    job = await session.get(ProcessingJob, job_id)
    if job is None:
        # Race we should never hit (we just claimed it). Treat as no-op.
        await session.commit()
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    video = await session.get(Video, job.video_id)
    if video is None:
        # Video deleted between enqueue and claim. Mark the orphan failed
        # so we don't keep handing it out.
        job.status = JobStatus.failed
        job.error = "video row missing"
        job.finished_at = _utcnow()
        await session.commit()
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    await session.commit()
    return ClaimResponse(
        job_id=job.id,
        video_id=video.id,
        incident_id=video.incident_id,
        original_path=video.original_path,
        duration_seconds=float(video.duration_seconds or 0.0),
    )


async def _load_proxy_job(
    session: AsyncSession, job_id: int
) -> ProcessingJob:
    job = await session.get(ProcessingJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.kind != JobKind.proxy:
        raise HTTPException(
            status_code=409,
            detail=f"Job {job_id} is kind={job.kind.value}, not proxy",
        )
    return job


@router.post("/jobs/{job_id}/progress", status_code=status.HTTP_204_NO_CONTENT)
async def update_progress(
    job_id: int,
    body: ProgressRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    job = await _load_proxy_job(session, job_id)
    job.progress = body.progress
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/jobs/{job_id}/ready", status_code=status.HTTP_204_NO_CONTENT)
async def mark_ready(
    job_id: int,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    job = await _load_proxy_job(session, job_id)
    job.status = JobStatus.ready
    job.progress = 100
    job.error = None
    job.finished_at = _utcnow()
    # Mirror worker/app/runner.py::_maybe_enqueue_vision. The in-container
    # worker triggers vision via _on_job_completed when its proxy handler
    # finishes; the host proxy worker bypasses that path entirely, so without
    # this insert the vision stage never fires for any video proxied on the
    # host (PROXY_MAX_CONCURRENCY=0 mode). backfill_vision_jobs only runs at
    # worker boot, which doesn't help videos proxied after startup.
    video_id = job.video_id
    await session.execute(
        text(
            """
            INSERT INTO processing_jobs
                (video_id, kind, status, progress, attempts, created_at)
            SELECT :v, 'vision', 'pending', 0, 0, :now
             WHERE NOT EXISTS (
                SELECT 1 FROM processing_jobs
                 WHERE video_id = :v AND kind = 'vision'
             )
            """
        ),
        {"v": video_id, "now": _utcnow()},
    )
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/jobs/{job_id}/failed", status_code=status.HTTP_204_NO_CONTENT)
async def mark_failed(
    job_id: int,
    body: FailedRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    job = await _load_proxy_job(session, job_id)
    job.status = JobStatus.failed
    job.error = body.error[:4000] if body.error else None
    job.finished_at = _utcnow()
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
