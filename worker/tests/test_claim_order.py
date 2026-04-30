"""Regression test: claim ordering prefers earliest-uploaded video.

Locks the invariant that a batch of videos drains in submission order
instead of round-robining. The user-visible bug this prevents: every
video stuck at "Ingesting 8/9" simultaneously when many videos are
registered in quick succession.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest_asyncio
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

from app.runner import _CLAIM_ANALYSIS_SQL, _CLAIM_PROXY_SQL, _claim_one


_ALL_KINDS = (
    JobKind.hash,
    JobKind.probe,
    JobKind.proxy,
    JobKind.waveform_1s,
    JobKind.thumbs_1s,
    JobKind.waveform_100ms,
    JobKind.waveform_10ms,
    JobKind.thumbs_5f,
    JobKind.motion,
)


async def _seed(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> tuple[str, str]:
    """Insert two videos with deterministic created_at, plus all 9 jobs each.

    Returns (older_video_id, newer_video_id). Older video's jobs are
    inserted *after* the newer video's jobs so id-ordering and
    created_at-ordering disagree — the test then verifies created_at wins.
    """
    incident_id = new_id()
    older_id = new_id()
    newer_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)

    async with sessionmaker_() as session:
        session.add(
            Incident(id=incident_id, name="t", case_number="", investigator="", notes="", created_at=base)
        )
        session.add(
            Video(
                id=newer_id,
                incident_id=incident_id,
                original_path="/data/incidents/t/originals/newer.mp4",
                original_filename="newer.mp4",
                created_at=base + timedelta(seconds=10),
            )
        )
        session.add(
            Video(
                id=older_id,
                incident_id=incident_id,
                original_path="/data/incidents/t/originals/older.mp4",
                original_filename="older.mp4",
                created_at=base,
            )
        )
        await session.flush()

        # Insert newer-video jobs first so they get LOWER ids than older's.
        # If ordering used id ASC, newer would win — this is the bait.
        for k in _ALL_KINDS:
            session.add(ProcessingJob(video_id=newer_id, kind=k, status=JobStatus.pending))
        await session.flush()
        for k in _ALL_KINDS:
            session.add(ProcessingJob(video_id=older_id, kind=k, status=JobStatus.pending))
        await session.commit()

    return older_id, newer_id


@pytest.mark.asyncio
async def test_analysis_pool_drains_older_video_first(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    older_id, newer_id = await _seed(sessionmaker_)

    # 8 non-proxy kinds per video, so 16 total claims expected.
    claimed_video_ids: list[str] = []
    async with sessionmaker_() as session:
        for _ in range(16):
            job_id = await _claim_one(session, _CLAIM_ANALYSIS_SQL)
            assert job_id is not None
            row = await session.get(ProcessingJob, job_id)
            assert row is not None
            claimed_video_ids.append(row.video_id)

    # First 8 claims must all belong to the older video; next 8 to the newer.
    assert claimed_video_ids[:8] == [older_id] * 8, (
        f"older video should drain first; got order: {claimed_video_ids}"
    )
    assert claimed_video_ids[8:] == [newer_id] * 8


@pytest.mark.asyncio
async def test_proxy_pool_picks_older_video_first(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    older_id, newer_id = await _seed(sessionmaker_)

    async with sessionmaker_() as session:
        first = await _claim_one(session, _CLAIM_PROXY_SQL)
        second = await _claim_one(session, _CLAIM_PROXY_SQL)

        assert first is not None and second is not None
        first_row = await session.get(ProcessingJob, first)
        second_row = await session.get(ProcessingJob, second)
        assert first_row is not None and second_row is not None

        assert first_row.video_id == older_id
        assert first_row.kind == JobKind.proxy
        assert second_row.video_id == newer_id
        assert second_row.kind == JobKind.proxy


@pytest.mark.asyncio
async def test_kind_priority_within_one_video(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    """Within a single video, the analysis pool walks kinds in pipeline order.

    Defensive guarantee: even if hash/probe somehow co-exist with derived
    kinds in pending state, hash goes first, then probe, then the derived
    enrichment kinds in the documented pipeline order.
    """
    incident_id = new_id()
    video_id = new_id()
    now = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)

    async with sessionmaker_() as session:
        session.add(
            Incident(id=incident_id, name="t", case_number="", investigator="", notes="", created_at=now)
        )
        session.add(
            Video(
                id=video_id,
                incident_id=incident_id,
                original_path="/data/incidents/t/originals/v.mp4",
                original_filename="v.mp4",
                created_at=now,
            )
        )
        await session.flush()
        # Insert in REVERSE pipeline order so id-ordering disagrees with kind-priority.
        for k in reversed(_ALL_KINDS):
            session.add(ProcessingJob(video_id=video_id, kind=k, status=JobStatus.pending))
        await session.commit()

    expected_non_proxy_order = [k for k in _ALL_KINDS if k != JobKind.proxy]
    claimed: list[JobKind] = []
    async with sessionmaker_() as session:
        for _ in range(len(expected_non_proxy_order)):
            job_id = await _claim_one(session, _CLAIM_ANALYSIS_SQL)
            assert job_id is not None
            row = await session.get(ProcessingJob, job_id)
            assert row is not None
            claimed.append(row.kind)

    assert claimed == expected_non_proxy_order, (
        f"expected pipeline order {expected_non_proxy_order}, got {claimed}"
    )
