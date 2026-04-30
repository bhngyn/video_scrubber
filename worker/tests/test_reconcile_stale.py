"""Regression test: container reconciler must not touch host-worker claims.

The container worker's startup reconciler resets ``processing`` rows so a
crashed worker can't leak hung jobs. The host-side proxy worker
(``scripts/proxy_worker_host.py``) runs out-of-process and may be mid-encode
when the container restarts. If the reconciler resets the host's claim, a
second worker can grab the same job and produce a corrupted proxy.

This test pins the WHERE filter: rows with ``worker_id LIKE 'host/%'`` and
rows held by the current container worker_id are left alone; everything else
in ``processing`` is reset to ``pending``.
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

from app import runner


@pytest.mark.asyncio
async def test_reconciler_skips_host_and_self_claims(
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    incident_id = new_id()
    video_id = new_id()
    now = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)

    async with sessionmaker_() as session:
        session.add(
            Incident(
                id=incident_id,
                name="t",
                case_number="",
                investigator="",
                notes="",
                created_at=now,
            )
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

        host_job = ProcessingJob(
            video_id=video_id,
            kind=JobKind.proxy,
            status=JobStatus.processing,
            worker_id="host/macbook/12345",
            claimed_at=now,
            started_at=now,
        )
        prior_container_job = ProcessingJob(
            video_id=video_id,
            kind=JobKind.waveform_1s,
            status=JobStatus.processing,
            worker_id="container-worker/9999",
            claimed_at=now,
            started_at=now,
        )
        self_job = ProcessingJob(
            video_id=video_id,
            kind=JobKind.thumbs_1s,
            status=JobStatus.processing,
            worker_id=runner._worker_id(),
            claimed_at=now,
            started_at=now,
        )
        unclaimed_job = ProcessingJob(
            video_id=video_id,
            kind=JobKind.motion,
            status=JobStatus.processing,
            worker_id=None,
            claimed_at=None,
            started_at=None,
        )
        session.add_all([host_job, prior_container_job, self_job, unclaimed_job])
        await session.commit()
        host_id = host_job.id
        prior_id = prior_container_job.id
        self_id = self_job.id
        unclaimed_id = unclaimed_job.id

    monkeypatch.setattr(runner, "session_factory", lambda: sessionmaker_)

    reset = await runner.reconcile_stale_claims()
    # Only the prior-container claim and the unclaimed row are reset.
    assert reset == 2

    async with sessionmaker_() as session:
        host = await session.get(ProcessingJob, host_id)
        prior = await session.get(ProcessingJob, prior_id)
        self_ = await session.get(ProcessingJob, self_id)
        unclaimed = await session.get(ProcessingJob, unclaimed_id)
        assert host is not None and prior is not None
        assert self_ is not None and unclaimed is not None

        assert host.status == JobStatus.processing
        assert host.worker_id == "host/macbook/12345"

        assert self_.status == JobStatus.processing
        assert self_.worker_id == runner._worker_id()

        assert prior.status == JobStatus.pending
        assert prior.worker_id is None

        assert unclaimed.status == JobStatus.pending
        assert unclaimed.worker_id is None
