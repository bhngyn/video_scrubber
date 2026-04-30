"""Server-Sent Events for live per-video job status.

The worker writes to the DB; the backend polls every ``POLL_MS`` ms while at
least one client is connected to a given stream. Snapshot diffs are emitted as
``data:`` events; no event when nothing changed; heartbeat every ``HEARTBEAT_S``
seconds so proxies don't drop the connection.

Two stream variants:

- ``/videos/{video_id}/jobs/stream`` — single-video stream, used by the video
  review page where the user is focused on one clip.
- ``/incidents/{incident_id}/jobs/stream`` — multi-video stream covering every
  video in the incident. Used by the incident detail page so we don't open one
  EventSource per video and hit the browser's per-origin connection cap (~6).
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

from video_explorer_common.db.models import Incident, JobStatus, ProcessingJob, Video
from video_explorer_common.db.session import session_factory
from video_explorer_common.log import get_logger

from app.services.job_eta import estimate_eta_seconds
from app.services.sse_buffer import record as record_sse

router = APIRouter(tags=["sse"])
log = get_logger("backend.jobs_stream")

POLL_MS = 250
HEARTBEAT_S = 15.0


def _digest(jobs: list[dict[str, Any]]) -> str:
    """Stable hash so we only emit when something changed.

    Includes the new ``stage`` / ``progress_detail`` / ``eta_seconds``
    fields so substage-only changes (no progress %) still tick the SSE.
    """
    canonical = json.dumps(
        [
            (
                j["id"],
                j["status"],
                j["progress"],
                j.get("stage"),
                j.get("progress_detail"),
                j.get("eta_seconds"),
                j["error"],
                j["finished_at"],
            )
            for j in jobs
        ],
        sort_keys=True,
    )
    return hashlib.sha1(canonical.encode("utf-8")).hexdigest()


def _job_to_dict(job: ProcessingJob) -> dict[str, Any]:
    """Serialize a job. ``eta_seconds`` is filled in by the caller (it
    needs an extra DB read per kind, kept out of this hot path)."""
    return {
        "id": job.id,
        "video_id": job.video_id,
        "kind": job.kind.value if hasattr(job.kind, "value") else job.kind,
        "status": job.status.value if hasattr(job.status, "value") else job.status,
        "progress": job.progress,
        "stage": job.stage,
        "progress_detail": job.progress_detail,
        "eta_seconds": None,  # populated downstream when in-flight
        "error": job.error,
        "attempts": job.attempts,
        "started_at": job.started_at.isoformat() if job.started_at else None,
        "finished_at": job.finished_at.isoformat() if job.finished_at else None,
    }


async def _attach_etas(
    session: AsyncSession,
    jobs: list[dict[str, Any]],
) -> None:
    """In-place: fill ``eta_seconds`` for any job currently processing.

    The estimator caches per-kind for 30s, so a steady-state SSE stream
    issues at most one extra DB query per visible kind per cache window.
    """
    processing = JobStatus.processing.value
    for j in jobs:
        if j["status"] == processing and 0 < (j["progress"] or 0) < 100:
            j["eta_seconds"] = await estimate_eta_seconds(
                session, j["kind"], int(j["progress"])
            )


async def _snapshot(session: AsyncSession, video_id: str) -> list[dict[str, Any]]:
    res = await session.execute(
        select(ProcessingJob)
        .where(ProcessingJob.video_id == video_id)
        .order_by(ProcessingJob.id.asc())
    )
    jobs = [_job_to_dict(j) for j in res.scalars().all()]
    await _attach_etas(session, jobs)
    return jobs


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


async def _incident_snapshot(
    session: AsyncSession, incident_id: str
) -> dict[str, list[dict[str, Any]]]:
    """All jobs for every video in the incident, grouped by ``video_id``.

    Includes videos with zero jobs so the client can clear stale state if the
    last job for a deleted/failed video disappears.
    """
    video_rows = await session.execute(
        select(Video.id).where(Video.incident_id == incident_id)
    )
    video_ids = [vid for (vid,) in video_rows.all()]
    grouped: dict[str, list[dict[str, Any]]] = {vid: [] for vid in video_ids}

    if not video_ids:
        return grouped

    job_rows = await session.execute(
        select(ProcessingJob)
        .where(ProcessingJob.video_id.in_(video_ids))
        .order_by(ProcessingJob.video_id.asc(), ProcessingJob.id.asc())
    )
    for job in job_rows.scalars().all():
        grouped.setdefault(job.video_id, []).append(_job_to_dict(job))
    # Attach ETAs once across the flat list (cache hit on second+ kind).
    flat = [j for jobs in grouped.values() for j in jobs]
    await _attach_etas(session, flat)
    return grouped


@router.get("/incidents/{incident_id}/jobs/stream")
async def stream_incident_jobs(
    incident_id: str, request: Request
) -> EventSourceResponse:
    sf = session_factory()
    async with sf() as session:
        if (await session.get(Incident, incident_id)) is None:
            raise HTTPException(status_code=404, detail="Incident not found")

    async def event_gen() -> AsyncIterator[dict[str, str]]:
        # First tick emits the full set; subsequent ticks emit only videos
        # whose digest changed. Videos that disappear (deleted) get a final
        # empty-list emit so the client cache can drop them.
        last_digests: dict[str, str] = {}
        last_heartbeat = asyncio.get_event_loop().time()
        first_tick = True
        log.info("sse_incident_stream_open", incident_id=incident_id)
        try:
            while True:
                if await request.is_disconnected():
                    break
                async with sf() as session:
                    grouped = await _incident_snapshot(session, incident_id)

                changed: dict[str, list[dict[str, Any]]] = {}
                seen: set[str] = set()
                for video_id, jobs in grouped.items():
                    seen.add(video_id)
                    d = _digest(jobs)
                    if first_tick or last_digests.get(video_id) != d:
                        changed[video_id] = jobs
                        last_digests[video_id] = d
                # Videos that vanished since the last tick — emit an empty
                # list so the client clears them.
                for gone in [vid for vid in last_digests if vid not in seen]:
                    changed[gone] = []
                    del last_digests[gone]

                if changed:
                    payload = {"videos": changed}
                    record_sse(f"incident:{incident_id}", "snapshot", payload)
                    yield {"event": "snapshot", "data": json.dumps(payload)}
                    last_heartbeat = asyncio.get_event_loop().time()
                else:
                    now = asyncio.get_event_loop().time()
                    if now - last_heartbeat >= HEARTBEAT_S:
                        yield {"event": "heartbeat", "data": "{}"}
                        last_heartbeat = now

                first_tick = False
                await asyncio.sleep(POLL_MS / 1000)
        finally:
            log.info("sse_incident_stream_close", incident_id=incident_id)

    return EventSourceResponse(event_gen())
