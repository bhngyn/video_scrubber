"""Worker job-claim loop.

A single async event loop drives N workers (default ``min(cpu//2, 3)``). Each
worker repeatedly claims a single ``pending`` job in an atomic UPDATE…RETURNING,
runs the registered handler with full stderr captured to ``data/logs/jobs/<id>.log``,
and persists status/error/progress.

Concurrency is bounded by an ``asyncio.Semaphore`` so we don't fork too many
ffmpegs at once.
"""
from __future__ import annotations

import asyncio
import os
import socket
import traceback
from datetime import datetime, timezone

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from sasha_common.config import get_settings
from sasha_common.db.models import JobKind, JobStatus, ProcessingJob, Video
from sasha_common.db.session import session_factory
from sasha_common.log import bind_contextvars, clear_contextvars, get_logger
from sasha_common.storage import job_log_path

from .jobs import base as jobs_base
from .jobs import hash_job  # noqa: F401  (registers handler)
from .jobs import motion_job  # noqa: F401
from .jobs import probe_job  # noqa: F401
from .jobs import proxy_job  # noqa: F401
from .jobs import thumbs_job  # noqa: F401
from .jobs import waveform_job  # noqa: F401


log = get_logger("worker.runner")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _worker_id() -> str:
    return f"{socket.gethostname()}/{os.getpid()}"


# Job-claim SQL. We try to claim one pending row and flip it to processing
# atomically so two workers can't grab the same job. SQLite supports
# ``UPDATE … RETURNING`` since 3.35.
_CLAIM_SQL = text(
    """
    UPDATE processing_jobs
       SET status = 'processing',
           worker_id = :worker_id,
           claimed_at = :now,
           started_at = :now
     WHERE id = (
        SELECT id FROM processing_jobs
         WHERE status = 'pending'
         ORDER BY id ASC
         LIMIT 1
     )
    RETURNING id
    """
)


async def _claim_one(session: AsyncSession) -> int | None:
    res = await session.execute(
        _CLAIM_SQL, {"worker_id": _worker_id(), "now": _utcnow()}
    )
    row = res.first()
    await session.commit()
    return int(row[0]) if row else None


async def _mark_failed(job_id: int, exc: BaseException) -> None:
    """Open a fresh, isolated session and flip the job to failed.

    Never raises. Always logs the outcome so a stuck job is loud, not silent.
    """
    sf = session_factory()
    err_text = f"{type(exc).__name__}: {exc}"[:4000]
    try:
        async with sf() as fresh:
            fresh_job = await fresh.get(ProcessingJob, job_id)
            if fresh_job is None:
                log.warning("mark_failed_job_missing", job_id=job_id, error=err_text)
                return
            fresh_job.status = JobStatus.failed
            fresh_job.error = err_text
            fresh_job.finished_at = _utcnow()
            await fresh.commit()
        log.error("job_failed", job_id=job_id, error=err_text)
    except Exception as inner:  # noqa: BLE001
        log.error("mark_failed_crashed", job_id=job_id, error=str(inner), original=err_text)


async def _run_one(job_id: int) -> None:
    log_path = job_log_path(job_id)
    sf = session_factory()
    bind_contextvars(job_id=job_id)

    try:
        # Phase 1: load the job + video in a short-lived session.
        async with sf() as session:
            job = await session.get(ProcessingJob, job_id)
            if job is None:
                log.warning("claim_missing_job")
                return
            video = await session.get(Video, job.video_id)
            if video is None:
                await _mark_failed(job_id, RuntimeError("video row missing"))
                return
            bind_contextvars(
                video_id=video.id,
                incident_id=video.incident_id,
                job_kind=job.kind.value,
            )
            log.info("job_start", attempts=job.attempts)
            handler = jobs_base.get_handler(job.kind)

        if handler is None:
            await _mark_failed(job_id, RuntimeError(f"no handler for kind {job.kind.value}"))
            return

        # Phase 2: open a long-lived session for the handler, plus the log file.
        try:
            async with jobs_base.open_job_log(log_path) as log_file:
                log_file.write(
                    f"==== job {job_id} kind={job.kind.value} video={video.id} "
                    f"start={_utcnow().isoformat()} worker={_worker_id()} ====\n"
                )
                log_file.flush()

                async with sf() as session:
                    # Re-attach to fresh session.
                    job = await session.get(ProcessingJob, job_id)
                    video = await session.get(Video, job.video_id) if job else None
                    if job is None or video is None:
                        await _mark_failed(job_id, RuntimeError("row vanished mid-run"))
                        return
                    ctx = jobs_base.JobContext(
                        job=job,
                        video=video,
                        session=session,
                        log_file=log_file,
                        worker_id=_worker_id(),
                    )
                    try:
                        await handler(ctx)
                    except BaseException as exc:
                        tb = traceback.format_exc()
                        try:
                            log_file.write(tb)
                            log_file.flush()
                        except OSError:
                            pass
                        try:
                            await session.rollback()
                        except Exception:  # noqa: BLE001
                            pass
                        await _mark_failed(job_id, exc)
                        return

                    # Success path.
                    job.status = JobStatus.ready
                    job.progress = 100
                    job.error = None
                    job.finished_at = _utcnow()
                    try:
                        await session.commit()
                    except Exception as exc:  # noqa: BLE001
                        await _mark_failed(job_id, exc)
                        return
                    log.info("job_ready")
                    try:
                        await _on_job_completed(session, job, video)
                    except Exception as exc:  # noqa: BLE001
                        # Don't fail the original job; it succeeded. Log loudly.
                        log.error("post_completion_hook_failed", error=str(exc))
        except BaseException as exc:
            # Last-resort safety net if anything outside the inner try blew up.
            await _mark_failed(job_id, exc)
            return
    finally:
        clear_contextvars()


async def _on_job_completed(session: AsyncSession, job: ProcessingJob, video: Video) -> None:
    """Post-success hook. After ``probe`` lands, the rest of the pipeline can
    be enqueued. M3 stops at probe; the proxy / waveform / thumb / motion fan-out
    is wired in later milestones."""
    if job.kind == JobKind.probe:
        await _enqueue_post_probe(session, video)


_POST_PROBE_KINDS: tuple[JobKind, ...] = (
    JobKind.proxy,
    JobKind.waveform_1s,
    JobKind.thumbs_1s,
    JobKind.waveform_100ms,
    JobKind.waveform_10ms,
    JobKind.thumbs_5f,
    JobKind.motion,
)


async def _enqueue_post_probe(session: AsyncSession, video: Video) -> None:
    """After ``probe`` succeeds, fan out the seven derived-asset jobs.

    Order matters for *user experience*, not correctness — coarse tiers first
    so the timeline starts populating sooner. Idempotent: skips kinds already
    present for this video.
    """
    existing = await session.execute(
        text("SELECT kind FROM processing_jobs WHERE video_id=:v"),
        {"v": video.id},
    )
    have = {row[0] for row in existing.all()}

    to_enqueue: list[JobKind] = [k for k in _POST_PROBE_KINDS if k.value not in have]
    for kind in to_enqueue:
        session.add(ProcessingJob(video_id=video.id, kind=kind))
    if to_enqueue:
        await session.commit()
        log.info(
            "post_probe_enqueued",
            video_id=video.id,
            kinds=[k.value for k in to_enqueue],
        )


async def worker_loop(loop_id: int, semaphore: asyncio.Semaphore, stop: asyncio.Event) -> None:
    """One worker loop. N of these run concurrently."""
    sf = session_factory()
    backoff_s = 0.25
    while not stop.is_set():
        async with sf() as session:
            try:
                job_id = await _claim_one(session)
            except Exception as exc:  # noqa: BLE001
                log.warning("claim_error", error=str(exc), loop=loop_id)
                await asyncio.sleep(min(backoff_s, 5.0))
                backoff_s = min(backoff_s * 2, 5.0)
                continue
        if job_id is None:
            try:
                await asyncio.wait_for(stop.wait(), timeout=0.5)
            except asyncio.TimeoutError:
                pass
            continue
        backoff_s = 0.25
        async with semaphore:
            await _run_one(job_id)


async def reconcile_stale_claims() -> int:
    """Reset jobs left in ``processing`` from a previous worker run.

    A stale claim means: status='processing', worker_id != ours. Without this,
    a worker crash or compose restart leaves the job hung forever — nothing
    will ever flip it back to pending.
    """
    sf = session_factory()
    async with sf() as session:
        res = await session.execute(
            text(
                """
                UPDATE processing_jobs
                   SET status = 'pending',
                       error = COALESCE(error, '') || char(10) || 'reconciled stale claim',
                       worker_id = NULL,
                       claimed_at = NULL,
                       started_at = NULL,
                       finished_at = NULL,
                       progress = 0
                 WHERE status = 'processing'
                """
            )
        )
        await session.commit()
        return res.rowcount or 0


async def run_workers(stop: asyncio.Event) -> None:
    settings = get_settings()
    n = settings.resolved_concurrency()
    reset = await reconcile_stale_claims()
    if reset:
        log.info("reconciled_stale_jobs", count=reset)
    semaphore = asyncio.Semaphore(n)
    log.info("worker_loops_starting", n=n)
    tasks = [asyncio.create_task(worker_loop(i, semaphore, stop)) for i in range(n)]
    try:
        await stop.wait()
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
