from __future__ import annotations

import os
from pathlib import Path

import aiofiles
from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import Settings, get_settings
from video_explorer_common.db.models import Incident, ProcessingJob, Video
from video_explorer_common.db.session import async_session
from video_explorer_common.ingest.proxy_validate import (  # noqa: F401 — B1 adds these
    SourceValidationError,
    probe_source_or_raise,
)
from video_explorer_common.log import bind_contextvars, get_logger
from video_explorer_common.storage import (
    ensure_incident_layout,
    originals_dir,
    sanitize_original_filename,
)

from app.schemas.job import JobRead
from app.schemas.video import VideoFromPathRequest, VideoRead
from app.services.jobs import enqueue_initial_jobs

router = APIRouter(tags=["videos"])
log = get_logger("backend.videos")

# Accepted video file extensions.  Must match list_test_videos filter.
_ACCEPTED_EXTENSIONS: frozenset[str] = frozenset(
    {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".mts"}
)

# ---------------------------------------------------------------------------
# Routes scoped to a parent incident
# ---------------------------------------------------------------------------


@router.get("/incidents/{incident_id}/videos", response_model=list[VideoRead])
async def list_videos(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> list[VideoRead]:
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    res = await session.execute(
        select(Video)
        .where(Video.incident_id == incident_id)
        .order_by(Video.created_at.asc())
    )
    return [VideoRead.model_validate(v) for v in res.scalars().all()]


@router.post(
    "/incidents/{incident_id}/videos",
    response_model=VideoRead,
    status_code=status.HTTP_201_CREATED,
)
async def upload_video(
    incident_id: str,
    request: Request,
    file: UploadFile,
    session: AsyncSession = Depends(async_session),
) -> VideoRead:
    """Streaming upload: write the body to disk in chunks, then register."""
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    raw_name = file.filename or "video"
    safe_name = sanitize_original_filename(raw_name)

    # Reject unsupported extensions before touching the filesystem.
    if Path(safe_name).suffix.lower() not in _ACCEPTED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported extension; accepted: {sorted(_ACCEPTED_EXTENSIONS)}",
        )

    ensure_incident_layout(incident_id)
    target_dir = originals_dir(incident_id)

    # Free-space precheck: require at least content_length + 256 MiB headroom.
    content_length_header = request.headers.get("content-length")
    if content_length_header is not None:
        try:
            content_length = int(content_length_header)
        except ValueError:
            content_length = None
    else:
        content_length = None

    if content_length is not None:
        sv = os.statvfs(target_dir)
        free_bytes = sv.f_bavail * sv.f_frsize
        headroom = 256 * 1024 * 1024  # 256 MiB
        if free_bytes < content_length + headroom:
            raise HTTPException(
                status_code=413,
                detail=(
                    f"Insufficient disk space: {free_bytes} bytes free, "
                    f"need at least {content_length + headroom} bytes "
                    f"(content + 256 MiB headroom)"
                ),
            )

    target = _disambiguate_path(target_dir / safe_name)

    bind_contextvars(incident_id=incident_id)
    log.info("video_upload_start", filename=safe_name, target=str(target))

    bytes_written = 0
    try:
        async with aiofiles.open(target, "wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                await out.write(chunk)
                bytes_written += len(chunk)
    except Exception:
        target.unlink(missing_ok=True)
        raise

    log.info("video_upload_complete", filename=safe_name, bytes=bytes_written)

    # Pre-enqueue validation: reject corrupt/non-video files before registration.
    try:
        probe_source_or_raise(target)
    except SourceValidationError as exc:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"Not a valid video: {exc}") from exc

    video = await _register_video(
        session,
        incident_id=incident_id,
        original_path=str(target),
        original_filename=raw_name,
    )
    return VideoRead.model_validate(video)


@router.post(
    "/incidents/{incident_id}/videos/from-path",
    response_model=VideoRead,
    status_code=status.HTTP_201_CREATED,
)
async def register_from_path(
    incident_id: str,
    payload: VideoFromPathRequest,
    settings: Settings = Depends(get_settings),
    session: AsyncSession = Depends(async_session),
) -> VideoRead:
    """Dev affordance: register a file already on disk under TEST_VIDEOS_ROOT.

    Hardlinks (or copies on EXDEV) into ``originals/`` so the original on the
    bind-mount is not modified, while the system still owns its copy.
    """
    if not settings.dev_ingest_from_path:
        raise HTTPException(status_code=403, detail="DEV_INGEST_FROM_PATH disabled")

    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    rel = payload.relative_path.lstrip("/")
    src = (settings.test_videos_root / rel).resolve()
    # Prevent escaping the bind mount via ".."
    try:
        src.relative_to(settings.test_videos_root.resolve())
    except ValueError:
        raise HTTPException(status_code=400, detail="Path escapes /test-videos") from None
    if not src.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {src}")

    # Reject unsupported extensions before touching originals/.
    if src.suffix.lower() not in _ACCEPTED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported extension; accepted: {sorted(_ACCEPTED_EXTENSIONS)}",
        )

    # Pre-enqueue validation: probe the source before copying into originals/.
    try:
        probe_source_or_raise(src)
    except SourceValidationError as exc:
        raise HTTPException(status_code=400, detail=f"Not a valid video: {exc}") from exc

    raw_name = src.name
    safe_name = sanitize_original_filename(raw_name)
    ensure_incident_layout(incident_id)
    target = _disambiguate_path(originals_dir(incident_id) / safe_name)

    bind_contextvars(incident_id=incident_id)
    log.info("video_from_path_start", src=str(src), target=str(target))

    try:
        os.link(src, target)
        method = "hardlink"
    except OSError:
        # Cross-device or unsupported — fall back to copy.
        import shutil

        shutil.copy2(src, target)
        method = "copy"

    log.info("video_from_path_complete", method=method, target=str(target))

    video = await _register_video(
        session,
        incident_id=incident_id,
        original_path=str(target),
        original_filename=raw_name,
    )
    return VideoRead.model_validate(video)


@router.get("/incidents/{incident_id}/test-videos")
async def list_test_videos(
    incident_id: str,
    settings: Settings = Depends(get_settings),
    session: AsyncSession = Depends(async_session),
) -> list[dict]:
    """List files under TEST_VIDEOS_ROOT for the dev path-ingest UI."""
    if not settings.dev_ingest_from_path:
        return []
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    root = settings.test_videos_root
    if not root.exists():
        return []

    out: list[dict] = []
    for p in sorted(root.rglob("*")):
        if not p.is_file():
            continue
        if p.suffix.lower() not in _ACCEPTED_EXTENSIONS:
            continue
        rel = p.relative_to(root)
        try:
            stat = p.stat()
        except OSError:
            continue
        out.append(
            {
                "relative_path": str(rel),
                "name": p.name,
                "size_bytes": stat.st_size,
                "mtime": stat.st_mtime,
            }
        )
    return out


# ---------------------------------------------------------------------------
# Routes scoped to a video
# ---------------------------------------------------------------------------


@router.get("/videos/{video_id}", response_model=VideoRead)
async def get_video(
    video_id: str, session: AsyncSession = Depends(async_session)
) -> VideoRead:
    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")
    return VideoRead.model_validate(video)


@router.delete("/videos/{video_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_video(
    video_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    import shutil

    from video_explorer_common.storage import derived_dir, proxy_dir, proxy_path

    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")

    incident_id = video.incident_id
    original_path = Path(video.original_path)

    await session.delete(video)
    await session.commit()

    # CLAUDE.md rule 1 says originals are evidence and are never modified —
    # but deleting a video is an explicit user action removing it, mirroring
    # the carve-out already documented for delete_incident below. The path
    # was sanitized at ingest (sanitize_original_filename + per-incident
    # dir), so original_path lives only under originals/<incident>/.
    if original_path.exists():
        try:
            original_path.unlink()
        except OSError as exc:
            log.warning("original_cleanup_failed", path=str(original_path), error=str(exc))
    # When PROXY_DATA_ROOT is set, the proxy lives outside derived/, so the
    # rmtree below won't reach it. Remove it explicitly first; idempotent in
    # the default case where the path is inside derived/.
    proxy_file = proxy_path(incident_id, video_id)
    if proxy_file.exists():
        try:
            proxy_file.unlink()
        except OSError as exc:
            log.warning("proxy_cleanup_failed", path=str(proxy_file), error=str(exc))
    derived = derived_dir(incident_id, video_id)
    if derived.exists():
        try:
            shutil.rmtree(derived)
        except OSError as exc:
            log.warning("derived_cleanup_failed", path=str(derived), error=str(exc))
    # Tidy the now-empty proxy directory on the external drive (no-op when
    # proxy_dir == derived_dir, since the rmtree above already cleaned it).
    proxy_parent = proxy_dir(incident_id, video_id)
    if proxy_parent != derived and proxy_parent.exists():
        try:
            proxy_parent.rmdir()
        except OSError:
            pass

    log.info("video_deleted", video_id=video_id)


@router.get("/videos/{video_id}/jobs", response_model=list[JobRead])
async def list_jobs(
    video_id: str, session: AsyncSession = Depends(async_session)
) -> list[JobRead]:
    res = await session.execute(
        select(ProcessingJob)
        .where(ProcessingJob.video_id == video_id)
        .order_by(ProcessingJob.id.asc())
    )
    return [JobRead.model_validate(j) for j in res.scalars().all()]


# ---------------------------------------------------------------------------
# Internals
# ---------------------------------------------------------------------------


async def _register_video(
    session: AsyncSession,
    *,
    incident_id: str,
    original_path: str,
    original_filename: str,
) -> Video:
    video = Video(
        incident_id=incident_id,
        original_path=original_path,
        original_filename=original_filename,
    )
    session.add(video)
    await session.flush()
    await enqueue_initial_jobs(session, video.id)
    await session.commit()
    await session.refresh(video)
    log.info(
        "video_registered",
        video_id=video.id,
        incident_id=incident_id,
        original_filename=original_filename,
    )
    return video


def _disambiguate_path(path: Path) -> Path:
    """If ``path`` already exists, append (1), (2), … to the stem."""
    if not path.exists():
        return path
    stem, suffix = path.stem, path.suffix
    parent = path.parent
    n = 1
    while True:
        candidate = parent / f"{stem} ({n}){suffix}"
        if not candidate.exists():
            return candidate
        n += 1
