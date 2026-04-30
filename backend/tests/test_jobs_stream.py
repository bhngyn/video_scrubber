"""Tests for the incident-scoped SSE snapshot helper.

The streaming generator itself (digest diffing, heartbeats, disconnect handling)
mirrors the existing per-video ``stream_jobs`` and isn't worth re-testing. The
new logic is the snapshot grouping in ``_incident_snapshot``: emit one bucket
per video in the incident, including videos with zero jobs.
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

from app.api.jobs_stream import _incident_snapshot


@pytest.mark.asyncio
async def test_incident_snapshot_groups_by_video(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    incident_id = new_id()
    other_incident_id = new_id()
    now = datetime.now(timezone.utc)

    async with sessionmaker_() as session:
        session.add(Incident(id=incident_id, name="Test", created_at=now))
        session.add(Incident(id=other_incident_id, name="Other", created_at=now))

        video_a = Video(
            id=new_id(),
            incident_id=incident_id,
            original_path="/tmp/a.mp4",
            original_filename="a.mp4",
            created_at=now,
        )
        video_b = Video(
            id=new_id(),
            incident_id=incident_id,
            original_path="/tmp/b.mp4",
            original_filename="b.mp4",
            created_at=now,
        )
        # A video in a different incident — must not appear in the snapshot.
        video_other = Video(
            id=new_id(),
            incident_id=other_incident_id,
            original_path="/tmp/o.mp4",
            original_filename="o.mp4",
            created_at=now,
        )
        session.add_all([video_a, video_b, video_other])
        await session.flush()

        session.add_all(
            [
                ProcessingJob(
                    video_id=video_a.id,
                    kind=JobKind.hash,
                    status=JobStatus.ready,
                    progress=100,
                    created_at=now,
                ),
                ProcessingJob(
                    video_id=video_a.id,
                    kind=JobKind.probe,
                    status=JobStatus.processing,
                    progress=50,
                    created_at=now,
                ),
                ProcessingJob(
                    video_id=video_other.id,
                    kind=JobKind.hash,
                    status=JobStatus.ready,
                    progress=100,
                    created_at=now,
                ),
            ]
        )
        await session.commit()

        grouped = await _incident_snapshot(session, incident_id)

    # Both videos in the incident appear, even video_b which has zero jobs.
    assert set(grouped.keys()) == {video_a.id, video_b.id}
    assert len(grouped[video_a.id]) == 2
    assert grouped[video_b.id] == []
    # The other-incident video is not leaked into this snapshot.
    assert video_other.id not in grouped

    kinds = sorted(j["kind"] for j in grouped[video_a.id])
    assert kinds == ["hash", "probe"]


@pytest.mark.asyncio
async def test_incident_snapshot_empty_when_no_videos(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    incident_id = new_id()
    now = datetime.now(timezone.utc)
    async with sessionmaker_() as session:
        session.add(Incident(id=incident_id, name="Empty", created_at=now))
        await session.commit()
        grouped = await _incident_snapshot(session, incident_id)
    assert grouped == {}
