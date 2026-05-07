"""Video Explorer backend — FastAPI app entry."""
from __future__ import annotations

import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI

from video_explorer_common.config import get_settings
from video_explorer_common.db.session import get_engine
from video_explorer_common.log import configure_logging, get_logger

from app.api.assemblies import router as assemblies_router
from app.api.audio_sync import router as audio_sync_router
from app.api.diag import router as diag_router
from app.api.duplicates import router as duplicates_router
from app.api.export import router as export_router
from app.api.health import router as health_router
from app.api.host_proxy import router as host_proxy_router
from app.api.host_vision import router as host_vision_router
from app.api.identities import router as identities_router
from app.api.incidents import router as incidents_router
from app.api.jobs_global_stream import router as jobs_global_stream_router
from app.api.jobs_stream import router as jobs_stream_router
from app.api.marker_categories import router as marker_categories_router
from app.api.markers import router as markers_router
from app.api.phash_search import router as phash_search_router
from app.api.repeated_segments import router as repeated_segments_router
from app.api.scene_matches import router as scene_matches_router
from app.api.sync_groups import router as sync_groups_router
from app.api.videos import router as videos_router
from app.api.vision_status import router as vision_status_router
from app.api.visual_search import router as visual_search_router
from app.api.workers_status import router as workers_status_router
from app.middleware.request_id import RequestIdMiddleware


def _prune_job_logs(job_log_dir: Path, *, max_age_days: int) -> None:
    """Delete per-job ffmpeg logs older than ``max_age_days``.

    The main app log uses RotatingFileHandler so it's bounded; per-job logs
    accumulate forever otherwise. Run on every backend startup — it's cheap
    (a single scandir) and self-correcting.
    """
    if not job_log_dir.exists():
        return
    cutoff = time.time() - max_age_days * 86400
    deleted = 0
    for entry in job_log_dir.iterdir():
        try:
            if entry.is_file() and entry.stat().st_mtime < cutoff:
                entry.unlink()
                deleted += 1
        except OSError:
            continue
    if deleted:
        get_logger("backend.startup").info(
            "job_logs_pruned", deleted=deleted, max_age_days=max_age_days
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    configure_logging(
        level=settings.log_level,
        container_role=settings.container_role,
        log_dir=settings.log_dir,
    )
    log = get_logger("backend.startup")

    # Ensure data directories exist.
    settings.data_root.mkdir(parents=True, exist_ok=True)
    settings.log_dir.mkdir(parents=True, exist_ok=True)
    settings.job_log_dir.mkdir(parents=True, exist_ok=True)
    settings.incidents_dir.mkdir(parents=True, exist_ok=True)
    settings.originals_root.mkdir(parents=True, exist_ok=True)

    # HOST_DATA_ROOT is required for Premiere XML export to produce paths the
    # investigator's host machine can resolve. Surface a loud warning if unset
    # — the exporter falls back to container paths but Premiere can't find them.
    if settings.host_data_root is None:
        log.warning(
            "host_data_root_unset",
            message="HOST_DATA_ROOT is unset; Premiere XML exports will produce container paths that the host cannot resolve",
        )

    # Per-job ffmpeg log retention sweep — the rotating handler bounds the
    # main app log, but per-job logs accumulate forever otherwise.
    _prune_job_logs(settings.job_log_dir, max_age_days=14)

    # Eagerly initialise engine + pragmas on the first connection.
    get_engine()

    log.info(
        "backend_started",
        data_root=str(settings.data_root),
        db_path=str(settings.db_path),
        diagnostics=settings.enable_diagnostics,
    )
    yield
    log.info("backend_stopped")


def create_app() -> FastAPI:
    app = FastAPI(
        title="Video Explorer",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.add_middleware(RequestIdMiddleware)

    # Routers — all mounted under /api
    app.include_router(health_router, prefix="/api")
    app.include_router(diag_router, prefix="/api")
    app.include_router(host_proxy_router, prefix="/api")
    app.include_router(host_vision_router, prefix="/api")
    app.include_router(incidents_router, prefix="/api")
    app.include_router(identities_router, prefix="/api")
    app.include_router(videos_router, prefix="/api")
    app.include_router(jobs_stream_router, prefix="/api")
    app.include_router(jobs_global_stream_router, prefix="/api")
    app.include_router(markers_router, prefix="/api")
    app.include_router(marker_categories_router, prefix="/api")
    app.include_router(sync_groups_router, prefix="/api")
    app.include_router(assemblies_router, prefix="/api")
    app.include_router(scene_matches_router, prefix="/api")
    app.include_router(repeated_segments_router, prefix="/api")
    app.include_router(phash_search_router, prefix="/api")
    app.include_router(audio_sync_router, prefix="/api")
    app.include_router(duplicates_router, prefix="/api")
    app.include_router(vision_status_router, prefix="/api")
    app.include_router(visual_search_router, prefix="/api")
    app.include_router(workers_status_router, prefix="/api")
    app.include_router(export_router, prefix="/api")
    return app


app = create_app()
