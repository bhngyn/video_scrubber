"""Server-Sent Events for live per-video job status.

The worker writes to the DB; the backend polls every ``POLL_MS`` ms while at
least one client is connected to a given stream. Snapshot diffs are emitted as
``data:`` events; no event when nothing changed; heartbeat every ``HEARTBEAT_S``
seconds so proxies don't drop the connection.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any, AsyncIterator

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette.sse import EventSourceResponse

from sasha_common.db.models import ProcessingJob, Video
from sasha_common.db.session import session_factory
from sasha_common.log import get_logger

from app.services.sse_buffer import record as record_sse

router = APIRouter(tags=["sse"])
log = get_logger("backend.jobs_stream")

POLL_MS = 250
HEARTBEAT_S = 15.0


def _digest(jobs: list[dict[str, Any]]) -> str:
    """Stable hash so we only emit when something changed."""
    canonical = json.dumps(
        [
            (j["id"], j["status"], j["progress"], j["error"], j["finished_at"])
            for j in jobs
        ],
        sort_keys=True,
    )
    return hashlib.sha1(canonical.encode("utf-8")).hexdigest()


def _job_to_dict(job: ProcessingJob) -> dict[str, Any]:
    return {
        "id": job.id,
        "video_id": job.video_id,
        "kind": job.kind.value if hasattr(job.kind, "value") else job.kind,
        "status": job.status.value if hasattr(job.status, "value") else job.status,
        "progress": job.progress,
        "error": job.error,
        "attempts": job.attempts,
        "started_at": job.started_at.isoformat() if job.started_at else None,
        "finished_at": job.finished_at.isoformat() if job.finished_at else None,
    }


async def _snapshot(session: AsyncSession, video_id: str) -> list[dict[str, Any]]:
    res = await session.execute(
        select(ProcessingJob)
        .where(ProcessingJob.video_id == video_id)
        .order_by(ProcessingJob.id.asc())
    )
    return [_job_to_dict(j) for j in res.scalars().all()]


async def _video_exists(session: AsyncSession, video_id: str) -> bool:
    return (await session.get(Video, video_id)) is not None


@router.get("/videos/{video_id}/jobs/stream")
async def stream_jobs(video_id: str, request: Request) -> EventSourceResponse:
    sf = session_factory()
    async with sf() as session:
        if not await _video_exists(session, video_id):
            raise HTTPException(status_code=404, detail="Video not found")

    async def event_gen() -> AsyncIterator[dict[str, str]]:
        last_digest = ""
        last_heartbeat = asyncio.get_event_loop().time()
        log.info("sse_stream_open", video_id=video_id)
        try:
            while True:
                if await request.is_disconnected():
                    break
                async with sf() as session:
                    jobs = await _snapshot(session, video_id)
                d = _digest(jobs)
                if d != last_digest:
                    last_digest = d
                    payload = {"jobs": jobs}
                    record_sse(video_id, "snapshot", payload)
                    yield {"event": "snapshot", "data": json.dumps(payload)}
                    last_heartbeat = asyncio.get_event_loop().time()
                else:
                    now = asyncio.get_event_loop().time()
                    if now - last_heartbeat >= HEARTBEAT_S:
                        yield {"event": "heartbeat", "data": "{}"}
                        last_heartbeat = now
                await asyncio.sleep(POLL_MS / 1000)
        finally:
            log.info("sse_stream_close", video_id=video_id)

    return EventSourceResponse(event_gen())
