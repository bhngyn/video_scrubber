"""App-wide job-queue summary stream.

Powers the global queue badge in the frontend header. Single SSE per
client, tiny payload — counts plus the top-N currently running jobs (so
the user can hover to see what's actually happening).

Counts are diffed across ticks so quiescent quiet periods only emit a
heartbeat. Top-running list is digested by ``(id, progress, stage,
progress_detail)`` so a job ticking from 47% → 48% does cause an emit (the
header bar moves), but pure no-op snapshots stay silent.

Polls at the same ``POLL_MS`` cadence as the per-incident stream — both
hit the same DB so there's no point being faster.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any, AsyncIterator

from fastapi import APIRouter, Request
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette.sse import EventSourceResponse

from video_explorer_common.db.models import (
    Incident,
    JobStatus,
    ProcessingJob,
    Video,
)
from video_explorer_common.db.session import session_factory
from video_explorer_common.log import get_logger

from app.services.job_eta import estimate_eta_seconds


router = APIRouter(tags=["sse"])
log = get_logger("backend.jobs_global_stream")

POLL_MS = 250
HEARTBEAT_S = 15.0
TOP_RUNNING = 8


def _digest(payload: dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, default=str)
    return hashlib.sha1(canonical.encode("utf-8")).hexdigest()


async def _build_summary(session: AsyncSession) -> dict[str, Any]:
    # Per-status counts (single grouped query).
    by_status_rows = await session.execute(
        select(ProcessingJob.status, func.count(ProcessingJob.id))
        .group_by(ProcessingJob.status)
    )
    counts = {s.value: 0 for s in JobStatus}
    for status, n in by_status_rows.all():
        key = status.value if hasattr(status, "value") else str(status)
        counts[key] = int(n)

    # Top-N processing jobs, joined to get human-readable context for the
    # tooltip — kind + filename + incident.
    top_rows = await session.execute(
        select(
            ProcessingJob.id,
            ProcessingJob.kind,
            ProcessingJob.progress,
            ProcessingJob.stage,
            ProcessingJob.progress_detail,
            ProcessingJob.video_id,
            Video.original_filename,
            Video.incident_id,
            Incident.name,
        )
        .join(Video, Video.id == ProcessingJob.video_id)
        .join(Incident, Incident.id == Video.incident_id)
        .where(ProcessingJob.status == JobStatus.processing)
        .order_by(ProcessingJob.claimed_at.asc().nulls_last())
        .limit(TOP_RUNNING)
    )
    top_running: list[dict[str, Any]] = []
    for row in top_rows.all():
        kind_value = row[1].value if hasattr(row[1], "value") else str(row[1])
        eta = await estimate_eta_seconds(session, row[1], int(row[2] or 0))
        top_running.append(
            {
                "id": int(row[0]),
                "kind": kind_value,
                "progress": int(row[2] or 0),
                "stage": row[3],
                "progress_detail": row[4],
                "eta_seconds": eta,
                "video_id": str(row[5]),
                "original_filename": str(row[6]),
                "incident_id": str(row[7]),
                "incident_name": str(row[8]),
            }
        )

    return {"counts": counts, "top_running": top_running}


@router.get("/jobs/stream")
async def stream_global_jobs(request: Request) -> EventSourceResponse:
    """Single app-wide queue summary stream. Mounted in the frontend
    header so every page sees the same counts."""
    sf = session_factory()

    async def event_gen() -> AsyncIterator[dict[str, str]]:
        last_digest = ""
        last_heartbeat = asyncio.get_event_loop().time()
        log.info("sse_global_open")
        try:
            while True:
                if await request.is_disconnected():
                    break
                async with sf() as session:
                    summary = await _build_summary(session)
                d = _digest(summary)
                if d != last_digest:
                    last_digest = d
                    yield {"event": "summary", "data": json.dumps(summary)}
                    last_heartbeat = asyncio.get_event_loop().time()
                else:
                    now = asyncio.get_event_loop().time()
                    if now - last_heartbeat >= HEARTBEAT_S:
                        yield {"event": "heartbeat", "data": "{}"}
                        last_heartbeat = now
                await asyncio.sleep(POLL_MS / 1000)
        finally:
            log.info("sse_global_close")

    return EventSourceResponse(event_gen())


@router.get("/jobs/summary")
async def get_jobs_summary() -> dict[str, Any]:
    """One-shot version of the SSE — fallback for clients that can't keep
    an EventSource open, plus a way for tests to assert without mocking SSE.
    """
    sf = session_factory()
    async with sf() as session:
        return await _build_summary(session)
