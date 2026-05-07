"""Internal API for the host-side vision worker.

Same trust model + design rationale as ``host_proxy.py``: nginx binds
``127.0.0.1:7777`` so only local processes can reach this. SQLite WAL
locks don't propagate cleanly across the macOS+virtiofs boundary, so
the host worker never opens the DB directly — it claims work, ships
results, and updates progress all via this API. The backend stays the
sole writer.

Wire format note: embeddings are base64-encoded float32 LE in the JSON
payload. The bytes round-trip into ``video_frame_embeddings.embedding``
/ ``video_detections.embedding`` unchanged, so the on-disk format is
identical regardless of which worker (host or in-container) produced
the row.
"""
from __future__ import annotations

import base64
import json
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import Settings, get_settings
from video_explorer_common.db.models import (
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    VideoDetection,
    VideoFrameEmbedding,
    WorkerHeartbeat,
)
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.host_vision import (
    VisionClaimRequest,
    VisionClaimResponse,
    VisionCompleteRequest,
    VisionFailedRequest,
    VisionHeartbeatRequest,
    VisionProgressRequest,
    VisionReconcileRequest,
    VisionReconcileResponse,
)


router = APIRouter(prefix="/_internal/host-vision", tags=["host-vision"])
log = get_logger("backend.host_vision")


# Atomic claim — mirrors worker/app/runner.py::_CLAIM_VISION_SQL exactly.
# The two queries MUST stay in lockstep so the host worker and the
# in-container vision pool (when enabled) maintain identical claim order.
# Mirror of worker/app/runner.py::MAX_JOB_ATTEMPTS — keep in lockstep.
MAX_JOB_ATTEMPTS = 5

_CLAIM_VISION_SQL = text(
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
           AND pj.kind = 'vision'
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
    if not settings.enable_diagnostics:
        raise HTTPException(status_code=404, detail="Host-vision API disabled")
    return settings


@router.post("/reconcile-stale", response_model=VisionReconcileResponse)
async def reconcile_stale(
    body: VisionReconcileRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> VisionReconcileResponse:
    """Reset vision jobs left in ``processing`` from a previous host-worker run."""
    res = await session.execute(
        text(
            """
            UPDATE processing_jobs
               SET status='pending',
                   error=COALESCE(error, '') || char(10) || 'reconciled stale host-vision claim',
                   worker_id=NULL,
                   claimed_at=NULL,
                   started_at=NULL,
                   finished_at=NULL,
                   progress=0
             WHERE status='processing' AND kind='vision'
               AND worker_id LIKE :prefix
            """
        ),
        {"prefix": f"{body.worker_id_prefix}%"},
    )
    await session.commit()
    return VisionReconcileResponse(reset=res.rowcount or 0)


@router.post("/claim", response_model=None)
async def claim(
    body: VisionClaimRequest,
    settings: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> VisionClaimResponse | Response:
    res = await session.execute(
        _CLAIM_VISION_SQL,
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
        await session.commit()
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    video = await session.get(Video, job.video_id)
    if video is None:
        job.status = JobStatus.failed
        job.error = "video row missing"
        job.finished_at = _utcnow()
        await session.commit()
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    # Compute the *container-side* path of the proxy. The host worker has
    # the host filesystem mounted; if the container's /data maps to
    # <repo>/data on the host, container path /data/incidents/<i>/derived/
    # <v>/proxy.mp4 corresponds to <repo>/data/incidents/<i>/derived/<v>/
    # proxy.mp4 on the host. The host worker rewrites the prefix using
    # DATA_ROOT just like the proxy worker does.
    proxy_in_container = (
        f"{settings.proxy_data_root_resolved}/incidents/"
        f"{video.incident_id}/derived/{video.id}/proxy.mp4"
    )

    await session.commit()
    return VisionClaimResponse(
        job_id=job.id,
        video_id=video.id,
        incident_id=video.incident_id,
        original_filename=video.original_filename,
        proxy_path_in_container=proxy_in_container,
        fps=float(video.fps or 0.0),
        duration_seconds=float(video.duration_seconds or 0.0),
    )


async def _load_vision_job(session: AsyncSession, job_id: int) -> ProcessingJob:
    job = await session.get(ProcessingJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.kind != JobKind.vision:
        raise HTTPException(
            status_code=409,
            detail=f"Job {job_id} is kind={job.kind.value}, not vision",
        )
    return job


@router.post("/jobs/{job_id}/progress", status_code=status.HTTP_204_NO_CONTENT)
async def update_progress(
    job_id: int,
    body: VisionProgressRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    job = await _load_vision_job(session, job_id)
    job.progress = body.progress
    if body.stage is not None:
        job.stage = body.stage[:64]
    if body.progress_detail is not None:
        job.progress_detail = body.progress_detail[:128]
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/jobs/{job_id}/complete", status_code=status.HTTP_204_NO_CONTENT)
async def mark_complete(
    job_id: int,
    body: VisionCompleteRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    job = await _load_vision_job(session, job_id)
    video_id = job.video_id

    # Replace-on-write: drop any existing rows for this video before
    # inserting fresh ones. Same idempotency story as the in-process
    # vision_job handler.
    await session.execute(
        delete(VideoFrameEmbedding).where(VideoFrameEmbedding.video_id == video_id)
    )
    await session.execute(
        delete(VideoDetection).where(VideoDetection.video_id == video_id)
    )

    for sample in body.samples:
        try:
            frame_blob = base64.b64decode(sample.embedding_b64, validate=True)
        except (ValueError, TypeError) as exc:
            raise HTTPException(
                status_code=422,
                detail=f"frame {sample.frame_number}: invalid embedding_b64 ({exc})",
            ) from exc
        session.add(
            VideoFrameEmbedding(
                video_id=video_id,
                frame_number=sample.frame_number,
                seconds=sample.seconds,
                encoder=sample.encoder,
                embedding=frame_blob,
            )
        )
        for det in sample.detections:
            try:
                det_blob = base64.b64decode(det.embedding_b64, validate=True)
            except (ValueError, TypeError) as exc:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"frame {sample.frame_number} detection: "
                        f"invalid embedding_b64 ({exc})"
                    ),
                ) from exc
            session.add(
                VideoDetection(
                    video_id=video_id,
                    frame_number=sample.frame_number,
                    seconds=sample.seconds,
                    class_name=det.class_name,
                    confidence=det.confidence,
                    bbox_x=det.bbox_x,
                    bbox_y=det.bbox_y,
                    bbox_w=det.bbox_w,
                    bbox_h=det.bbox_h,
                    encoder=sample.encoder,
                    embedding=det_blob,
                )
            )

    job.status = JobStatus.ready
    job.progress = 100
    job.stage = None
    job.progress_detail = None
    job.error = None
    job.finished_at = _utcnow()
    await session.commit()

    log.info(
        "host_vision_complete",
        job_id=job_id,
        video_id=video_id,
        encoder=body.encoder,
        samples=len(body.samples),
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/jobs/{job_id}/failed", status_code=status.HTTP_204_NO_CONTENT)
async def mark_failed(
    job_id: int,
    body: VisionFailedRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    job = await _load_vision_job(session, job_id)
    job.status = JobStatus.failed
    job.error = (body.error or "")[:4000] or None
    job.finished_at = _utcnow()
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/heartbeat", status_code=status.HTTP_204_NO_CONTENT)
async def heartbeat(
    body: VisionHeartbeatRequest,
    _: Settings = Depends(_ensure_enabled),
    session: AsyncSession = Depends(async_session),
) -> Response:
    """Upsert by (worker_kind, host) — one row per host per worker_kind.

    Settings page reads ``ORDER BY last_seen_at DESC`` filtered to
    ``worker_kind='vision'`` to show liveness. Stale heartbeats (>60s
    since last_seen_at) get rendered as "inactive".
    """
    now = _utcnow()
    existing = await session.execute(
        select(WorkerHeartbeat)
        .where(WorkerHeartbeat.worker_kind == body.worker_kind)
        .where(WorkerHeartbeat.host == body.host)
    )
    row = existing.scalar_one_or_none()
    info_text: str | None = body.info
    if info_text is not None:
        # Truncate any pathological JSON blob to keep the row size bounded.
        info_text = info_text[:4000]
    if row is None:
        session.add(
            WorkerHeartbeat(
                worker_kind=body.worker_kind,
                host=body.host,
                pid=body.pid,
                started_at=now,
                last_seen_at=now,
                info=info_text,
            )
        )
    else:
        row.last_seen_at = now
        if body.pid is not None:
            row.pid = body.pid
        if info_text is not None:
            row.info = info_text
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
