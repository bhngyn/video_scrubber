"""Per-kind ETA estimator unit tests.

Covers the rolling-stat math and edge cases (no completions, single
sample, in-progress jobs at boundary percentages). Live SSE wiring is
covered indirectly by ``test_jobs_stream.py``.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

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

from app.services.job_eta import (
    estimate_eta_seconds,
    get_seconds_per_percent,
    reset_cache_for_tests,
)


@pytest.fixture(autouse=True)
def _clear_cache():
    reset_cache_for_tests()
    yield
    reset_cache_for_tests()


async def _seed_completed(
    sm: async_sessionmaker[AsyncSession],
    *,
    kind: JobKind,
    elapsed_seconds_each: list[float],
) -> str:
    """Create one incident + one video and N completed jobs of the given
    kind, each lasting the corresponding number of seconds.
    """
    inc_id = new_id()
    vid_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    async with sm() as s:
        s.add(
            Incident(
                id=inc_id,
                name="x",
                case_number="",
                investigator="",
                notes="",
                created_at=base,
            )
        )
        s.add(
            Video(
                id=vid_id,
                incident_id=inc_id,
                original_path=f"/data/incidents/{inc_id}/originals/v.mp4",
                original_filename="v.mp4",
                created_at=base,
            )
        )
        for i, secs in enumerate(elapsed_seconds_each):
            start = base + timedelta(minutes=i * 10)
            fin = start + timedelta(seconds=secs)
            s.add(
                ProcessingJob(
                    video_id=vid_id,
                    kind=kind,
                    status=JobStatus.ready,
                    progress=100,
                    started_at=start,
                    finished_at=fin,
                )
            )
        await s.commit()
    return vid_id


@pytest.mark.asyncio
async def test_no_signal_when_no_completions(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker_() as s:
        s_per_pct, n = await get_seconds_per_percent(s, JobKind.proxy)
    assert s_per_pct is None
    assert n == 0
    async with sessionmaker_() as s:
        eta = await estimate_eta_seconds(s, JobKind.proxy, 50)
    assert eta is None


@pytest.mark.asyncio
async def test_uses_median_of_recent_completions(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    # One slow outlier should NOT swing the estimate.
    await _seed_completed(
        sessionmaker_, kind=JobKind.proxy, elapsed_seconds_each=[10, 12, 11, 60, 9]
    )
    async with sessionmaker_() as s:
        s_per_pct, n = await get_seconds_per_percent(s, JobKind.proxy)
    assert n == 5
    # Median of [9, 10, 11, 12, 60] = 11 seconds; / 100 = 0.11 s/pct.
    assert s_per_pct is not None
    assert abs(s_per_pct - 0.11) < 1e-6


@pytest.mark.asyncio
async def test_eta_returns_none_at_zero_percent(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    """A 0% ETA based on full-job median is misleading — withhold."""
    await _seed_completed(
        sessionmaker_, kind=JobKind.proxy, elapsed_seconds_each=[60]
    )
    async with sessionmaker_() as s:
        eta_zero = await estimate_eta_seconds(s, JobKind.proxy, 0)
        eta_one = await estimate_eta_seconds(s, JobKind.proxy, 1)
    assert eta_zero is None
    assert eta_one is not None
    assert eta_one > 0


@pytest.mark.asyncio
async def test_eta_returns_zero_at_complete(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker_() as s:
        eta = await estimate_eta_seconds(s, JobKind.proxy, 100)
    assert eta == 0


@pytest.mark.asyncio
async def test_eta_buckets_at_5_seconds(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    """Avoid jittery countdowns: ETA rounds to nearest 5s."""
    # 100s typical; at 50% remaining = 50s — exactly 5s aligned.
    await _seed_completed(
        sessionmaker_, kind=JobKind.proxy, elapsed_seconds_each=[100]
    )
    async with sessionmaker_() as s:
        eta = await estimate_eta_seconds(s, JobKind.proxy, 50)
    assert eta == 50

    # 103s typical; at 50% remaining ≈ 51.5s, should round to 50.
    reset_cache_for_tests()
    await _seed_completed(
        sessionmaker_, kind=JobKind.motion, elapsed_seconds_each=[103]
    )
    async with sessionmaker_() as s:
        eta = await estimate_eta_seconds(s, JobKind.motion, 50)
    assert eta is not None
    assert eta % 5 == 0
