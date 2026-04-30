"""Vision-acceleration status surfaces for the Settings page + backfill banner.

Two endpoints, both read-only and cheap:

- ``GET /api/vision/status`` — returns the most recent
  ``worker_heartbeats`` row scoped to ``worker_kind='vision'`` plus a
  computed ``active`` flag (``True`` iff ``last_seen_at`` is within the
  last 60s). Powers the Settings page section that tells the user
  whether their host MPS worker is alive.
- ``GET /api/backfill-status`` — returns per-job-kind progress
  ``{kind, completed, total, eta_seconds}`` for the long-tail kinds the
  user is most likely to be waiting on (vision today; transcription
  later). Powers the persistent "12 of 47 videos done" banner.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import (
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    WorkerHeartbeat,
)
from video_explorer_common.db.session import async_session

from app.services.job_eta import get_seconds_per_percent


router = APIRouter(tags=["vision-status"])


_HEARTBEAT_FRESH_S = 60


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@router.get("/vision/status")
async def get_vision_status(
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    """Latest vision-worker heartbeat + liveness.

    Returns the *most recent* row scoped to ``worker_kind='vision'``
    regardless of host — solo investigators rarely have more than one
    workstation, and if they do, the freshest heartbeat is the one that
    matters for "is acceleration on right now".

    Response shape (always 200):
        {
            "active": bool,
            "host": str | null,
            "pid": int | null,
            "device": str | null,        // parsed from info JSON when present
            "encoder": str | null,       //
            "detector": str | null,      //
            "started_at": iso str | null,
            "last_seen_at": iso str | null,
            "seconds_since_seen": int | null,
        }
    """
    res = await session.execute(
        select(WorkerHeartbeat)
        .where(WorkerHeartbeat.worker_kind == "vision")
        .order_by(WorkerHeartbeat.last_seen_at.desc())
        .limit(1)
    )
    hb = res.scalar_one_or_none()
    if hb is None:
        return {
            "active": False,
            "host": None,
            "pid": None,
            "device": None,
            "encoder": None,
            "detector": None,
            "started_at": None,
            "last_seen_at": None,
            "seconds_since_seen": None,
        }

    now = _utcnow()
    last_seen = hb.last_seen_at if hb.last_seen_at.tzinfo else hb.last_seen_at.replace(tzinfo=timezone.utc)
    delta = (now - last_seen).total_seconds()
    active = delta <= _HEARTBEAT_FRESH_S

    device: str | None = None
    encoder: str | None = None
    detector: str | None = None
    if hb.info:
        try:
            payload = json.loads(hb.info)
            if isinstance(payload, dict):
                device = payload.get("device")
                encoder = payload.get("encoder")
                detector = payload.get("detector")
        except (json.JSONDecodeError, TypeError):
            pass

    return {
        "active": active,
        "host": hb.host,
        "pid": hb.pid,
        "device": device,
        "encoder": encoder,
        "detector": detector,
        "started_at": (hb.started_at if hb.started_at.tzinfo else hb.started_at.replace(tzinfo=timezone.utc)).isoformat(),
        "last_seen_at": last_seen.isoformat(),
        "seconds_since_seen": int(delta),
    }


# Job kinds that benefit from a "X of Y done" banner. Cheap pipeline kinds
# (hash/probe) finish too fast to show progress; we'd flicker. Add new
# long-tail kinds here as they ship.
_BACKFILL_KINDS: tuple[JobKind, ...] = (JobKind.vision,)


@router.get("/backfill-status")
async def get_backfill_status(
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    """Per-job-kind backfill progress for the banner.

    For each tracked kind, returns:
        completed: count of videos with this kind in 'ready'
        total:     count of videos that *should* have this kind enqueued
                   (gated on the kind's prerequisite — vision needs proxy).
        eta_seconds: best-effort, derived from job_eta median.
    """
    out: list[dict[str, Any]] = []
    total_videos = (
        await session.execute(select(func.count(Video.id)))
    ).scalar_one()

    for kind in _BACKFILL_KINDS:
        # "Total" excludes videos for which the prerequisite isn't satisfied.
        # For vision: only videos with proxy=ready can be candidates.
        if kind == JobKind.vision:
            prereq = JobKind.proxy
            eligible = (
                await session.execute(
                    select(func.count(func.distinct(ProcessingJob.video_id)))
                    .where(ProcessingJob.kind == prereq)
                    .where(ProcessingJob.status == JobStatus.ready)
                )
            ).scalar_one()
        else:
            eligible = total_videos

        # Counts segmented by status for this kind.
        status_rows = await session.execute(
            select(ProcessingJob.status, func.count(ProcessingJob.video_id))
            .where(ProcessingJob.kind == kind)
            .group_by(ProcessingJob.status)
        )
        by_status = {
            (s.value if hasattr(s, "value") else str(s)): int(n)
            for s, n in status_rows.all()
        }
        completed = by_status.get("ready", 0)
        processing = by_status.get("processing", 0)
        pending = by_status.get("pending", 0)
        failed = by_status.get("failed", 0)

        # ETA: per-kind median × pending+processing remaining work, scaled
        # by 100% (assume each remaining job runs from scratch). Coarse but
        # honest — the banner is "roughly how much longer", not a contract.
        s_per_pct, _ = await get_seconds_per_percent(session, kind)
        if s_per_pct is None or pending + processing == 0:
            eta_seconds: int | None = None
        else:
            eta_seconds = max(1, int((pending + processing) * 100 * s_per_pct))

        out.append(
            {
                "kind": kind.value,
                "eligible": int(eligible),
                "completed": int(completed),
                "processing": int(processing),
                "pending": int(pending),
                "failed": int(failed),
                "eta_seconds": eta_seconds,
            }
        )

    return {"kinds": out, "checked_at": _utcnow().isoformat()}
