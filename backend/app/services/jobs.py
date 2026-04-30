"""Job enqueue helpers used by the backend.

Backend never *runs* jobs; it only inserts ``ProcessingJob`` rows for the
worker to claim. We enqueue ``hash`` and ``probe`` immediately on video
registration. The remaining seven kinds are enqueued by the worker after
``probe`` succeeds (it needs the probed metadata to schedule sensibly).
"""
from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import JobKind, ProcessingJob


INITIAL_JOBS: tuple[JobKind, ...] = (JobKind.hash, JobKind.probe)


async def enqueue_initial_jobs(session: AsyncSession, video_id: str) -> list[ProcessingJob]:
    jobs = [ProcessingJob(video_id=video_id, kind=k) for k in INITIAL_JOBS]
    for j in jobs:
        session.add(j)
    await session.flush()
    return jobs
