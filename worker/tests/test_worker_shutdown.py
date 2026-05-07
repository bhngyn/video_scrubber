"""Shutdown-signal handling for the worker loop.

Pins two behaviours introduced by the SIGTERM/cancel hardening:

1. ``worker_loop`` exits promptly when its task is cancelled — the
   in-flight ``_run_one`` call receives ``CancelledError`` and the loop
   terminates within the grace period.

2. ``_run_one`` does NOT mark the job as ``failed`` when cancelled —
   the row stays in ``processing`` so the boot reconciler can reset it
   to ``pending`` on next start, leaving no permanent damage.
"""
from __future__ import annotations

import asyncio
import io
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    new_id,
)

from app import runner
from app.runner import _run_one, worker_loop


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


async def _seed_video_and_job(
    sm: async_sessionmaker[AsyncSession],
    kind: JobKind = JobKind.proxy,
) -> tuple[str, int]:
    """Insert one incident + video + processing job. Returns (video_id, job_id).

    The job is inserted in ``processing`` state (already claimed by our worker)
    so that ``_run_one`` can load it and run the handler directly.
    """
    inc_id = new_id()
    vid_id = new_id()
    now = datetime(2026, 5, 6, 0, 0, 0, tzinfo=timezone.utc)
    async with sm() as session:
        session.add(
            Incident(
                id=inc_id,
                name="shutdown-test",
                case_number="",
                investigator="",
                notes="",
                created_at=now,
            )
        )
        session.add(
            Video(
                id=vid_id,
                incident_id=inc_id,
                original_path="/data/incidents/t/originals/v.mp4",
                original_filename="v.mp4",
                created_at=now,
            )
        )
        await session.flush()
        job = ProcessingJob(
            video_id=vid_id,
            kind=kind,
            status=JobStatus.processing,  # already claimed
            attempts=1,
            worker_id=runner._worker_id(),
            claimed_at=now,
            started_at=now,
        )
        session.add(job)
        await session.commit()
        return vid_id, job.id


@asynccontextmanager
async def _null_job_log(_path):  # noqa: ANN001
    """Stub for ``jobs_base.open_job_log`` that avoids real file I/O in tests."""
    yield io.StringIO()


# ---------------------------------------------------------------------------
# Test 1: worker_loop exits promptly on cancellation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_worker_loop_cancels_in_flight_task(
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cancelling the worker_loop task propagates into the in-flight _run_one.

    The handler is stubbed to block forever on an event that's never set,
    mimicking an ffmpeg encode. After cancellation, the loop should exit
    (CancelledError propagates out) within a short timeout — well under the
    30 s grace period.
    """
    # Track whether the stub was ever awaited and then cancelled.
    handler_reached = asyncio.Event()
    handler_cancelled = asyncio.Event()

    async def _blocking_handler(_job_id: int) -> None:
        handler_reached.set()
        # Block indefinitely — only exits via CancelledError.
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            handler_cancelled.set()
            raise

    monkeypatch.setattr(runner, "session_factory", lambda: sessionmaker_)
    monkeypatch.setattr(runner, "_run_one", _blocking_handler)

    # Seed a row so _claim_one's UPDATE…RETURNING has something to act on.
    _, job_id = await _seed_video_and_job(sessionmaker_)

    # Patch _claim_one to return our job_id once, then None forever.
    claim_calls = [0]

    async def _fake_claim(_session, _sql):  # noqa: ANN001
        if claim_calls[0] == 0:
            claim_calls[0] += 1
            return job_id
        return None

    monkeypatch.setattr(runner, "_claim_one", _fake_claim)

    stop = asyncio.Event()
    sem = asyncio.Semaphore(1)

    loop_task = asyncio.create_task(
        worker_loop("test-loop", sem, runner._CLAIM_ANALYSIS_SQL, stop)
    )

    # Wait until the handler is actually blocked inside _run_one.
    await asyncio.wait_for(handler_reached.wait(), timeout=2.0)

    # Simulate SIGTERM: cancel the loop task (mirrors run_workers's finally).
    loop_task.cancel()

    # The loop should finish (raise CancelledError) quickly — 5 s is generous.
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(loop_task, timeout=5.0)

    assert handler_cancelled.is_set(), "in-flight handler was not cancelled"


# ---------------------------------------------------------------------------
# Test 2: _run_one leaves the job in processing on CancelledError
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_one_does_not_mark_failed_on_cancel(
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """CancelledError in the handler must NOT flip the job row to 'failed'.

    The boot reconciler resets stale 'processing' rows to 'pending'; marking
    the row 'failed' instead would make the job permanently invisible after a
    clean docker compose stop.
    """
    _, job_id = await _seed_video_and_job(sessionmaker_, kind=JobKind.waveform_1s)

    async def _cancelling_handler(_ctx):  # noqa: ANN001
        raise asyncio.CancelledError

    monkeypatch.setattr(runner, "session_factory", lambda: sessionmaker_)

    # Stub file I/O so the test runs without a real job-log directory.
    import app.jobs.base as jobs_base  # noqa: PLC0415

    monkeypatch.setattr(jobs_base, "get_handler", lambda _kind: _cancelling_handler)
    monkeypatch.setattr(jobs_base, "open_job_log", _null_job_log)

    # _run_one should propagate CancelledError, not swallow it.
    with pytest.raises(asyncio.CancelledError):
        await _run_one(job_id)

    # The row must still be in 'processing' — NOT 'failed'.
    async with sessionmaker_() as session:
        job = await session.get(ProcessingJob, job_id)
        assert job is not None
        assert job.status == JobStatus.processing, (
            f"expected processing, got {job.status!r} — "
            "shutdown must not mark the job failed"
        )


# ---------------------------------------------------------------------------
# Test 3: run_workers exits within grace period on stop
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_workers_exits_on_stop(
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Setting the stop event causes run_workers to shut down all loops.

    No in-flight job here — tests the idle-pool shutdown path where the
    loops are waiting in asyncio.wait_for(stop.wait(), timeout=0.5).
    run_workers should return (not raise) after stop is set.
    """
    monkeypatch.setattr(runner, "session_factory", lambda: sessionmaker_)

    # Make reconcile/backfill no-ops so they don't hit the real DB path
    # (session_factory is mocked but these helpers build their own sessions).
    monkeypatch.setattr(runner, "reconcile_stale_claims", AsyncMock(return_value=0))
    monkeypatch.setattr(runner, "backfill_phash_jobs", AsyncMock(return_value=0))
    monkeypatch.setattr(runner, "backfill_vision_jobs", AsyncMock(return_value=0))
    monkeypatch.setattr(runner, "_warn_if_proxy_root_missing", lambda: None)
    monkeypatch.setattr(runner, "_migrate_existing_proxies", lambda: None)

    # Override concurrency so we get exactly 1 analysis loop, no proxy/vision.
    # Patch on the class, not the instance — Pydantic v2 blocks setattr on
    # instance attributes that are not declared model fields.
    from video_explorer_common.config import Settings  # noqa: PLC0415

    monkeypatch.setattr(Settings, "resolved_concurrency", lambda self: 1)
    monkeypatch.setattr(Settings, "resolved_proxy_concurrency", lambda self: 0)
    monkeypatch.setattr(Settings, "resolved_vision_concurrency", lambda self: 0)

    stop = asyncio.Event()
    workers_task = asyncio.create_task(runner.run_workers(stop))

    # Let the loop spin up then signal shutdown.
    await asyncio.sleep(0.05)
    stop.set()

    # run_workers should complete well within 5 s (grace period is 30 s but
    # idle loops exit immediately on cancel).
    await asyncio.wait_for(workers_task, timeout=5.0)
