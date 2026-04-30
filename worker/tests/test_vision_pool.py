"""Lock down the vision-pool claim contract.

The analysis pool MUST NOT claim ``vision`` jobs (those run on the
dedicated host MPS worker via the host-vision HTTP API, or in the
in-container vision pool when explicitly enabled). The vision pool MUST
ONLY claim ``vision`` jobs. If either invariant slips, the host worker
and the in-container worker would race and one of them would clobber the
other's progress.
"""
from __future__ import annotations

from datetime import datetime, timezone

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

from app.runner import (
    _CLAIM_ANALYSIS_SQL,
    _CLAIM_VISION_SQL,
    _claim_one,
)


async def _seed_one_of_each_kind(
    sm: async_sessionmaker[AsyncSession],
) -> dict[JobKind, int]:
    """Insert one pending job per kind for one video. Returns kind→job_id."""
    inc_id = new_id()
    vid_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    ids: dict[JobKind, int] = {}
    async with sm() as s:
        s.add(
            Incident(
                id=inc_id,
                name="t",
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
                original_path="/data/incidents/t/originals/v.mp4",
                original_filename="v.mp4",
                created_at=base,
            )
        )
        await s.flush()
        for kind in JobKind:
            j = ProcessingJob(
                video_id=vid_id,
                kind=kind,
                status=JobStatus.pending,
            )
            s.add(j)
            await s.flush()
            ids[kind] = j.id
        await s.commit()
    return ids


@pytest.mark.asyncio
async def test_vision_pool_claims_only_vision(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    ids = await _seed_one_of_each_kind(sessionmaker_)
    expected = ids[JobKind.vision]
    async with sessionmaker_() as s:
        claimed_id = await _claim_one(s, _CLAIM_VISION_SQL)
    assert claimed_id == expected


@pytest.mark.asyncio
async def test_analysis_pool_skips_vision_and_proxy(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    ids = await _seed_one_of_each_kind(sessionmaker_)
    # Drain everything the analysis pool will accept; collect kinds claimed.
    claimed_kinds: set[JobKind] = set()
    async with sessionmaker_() as s:
        while True:
            cid = await _claim_one(s, _CLAIM_ANALYSIS_SQL)
            if cid is None:
                break
            for kind, jid in ids.items():
                if jid == cid:
                    claimed_kinds.add(kind)
                    break
    # Analysis pool drained every non-vision, non-proxy kind...
    expected = {k for k in JobKind if k not in (JobKind.vision, JobKind.proxy)}
    assert claimed_kinds == expected
    # ...and left the vision + proxy rows in pending.
    async with sessionmaker_() as s:
        v_job = await s.get(ProcessingJob, ids[JobKind.vision])
        p_job = await s.get(ProcessingJob, ids[JobKind.proxy])
        assert v_job is not None and v_job.status == JobStatus.pending
        assert p_job is not None and p_job.status == JobStatus.pending


@pytest.mark.asyncio
async def test_vision_pool_skips_non_vision(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    ids = await _seed_one_of_each_kind(sessionmaker_)
    async with sessionmaker_() as s:
        # Mark vision as already done so the pool has nothing to claim.
        v = await s.get(ProcessingJob, ids[JobKind.vision])
        assert v is not None
        v.status = JobStatus.ready
        await s.commit()
    async with sessionmaker_() as s:
        claimed_id = await _claim_one(s, _CLAIM_VISION_SQL)
    assert claimed_id is None
