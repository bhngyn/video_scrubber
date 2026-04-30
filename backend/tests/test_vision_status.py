"""Tests for /api/vision/status and /api/backfill-status."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    WorkerHeartbeat,
    new_id,
)


@pytest.mark.asyncio
async def test_vision_status_inactive_when_no_heartbeat(client: AsyncClient) -> None:
    res = await client.get("/api/vision/status")
    assert res.status_code == 200
    data = res.json()
    assert data["active"] is False
    assert data["host"] is None
    assert data["device"] is None


@pytest.mark.asyncio
async def test_vision_status_active_for_fresh_heartbeat(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    now = datetime.now(timezone.utc)
    async with sessionmaker_() as s:
        s.add(
            WorkerHeartbeat(
                worker_kind="vision",
                host="macbook.local",
                pid=12345,
                started_at=now - timedelta(hours=1),
                last_seen_at=now - timedelta(seconds=5),
                info='{"device": "mps", "encoder": "dinov2_vits14", "detector": "yolov8n"}',
            )
        )
        await s.commit()
    res = await client.get("/api/vision/status")
    data = res.json()
    assert data["active"] is True
    assert data["host"] == "macbook.local"
    assert data["pid"] == 12345
    assert data["device"] == "mps"
    assert data["encoder"] == "dinov2_vits14"
    assert data["detector"] == "yolov8n"
    assert 0 <= data["seconds_since_seen"] < 60


@pytest.mark.asyncio
async def test_vision_status_inactive_for_stale_heartbeat(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    now = datetime.now(timezone.utc)
    async with sessionmaker_() as s:
        s.add(
            WorkerHeartbeat(
                worker_kind="vision",
                host="macbook.local",
                last_seen_at=now - timedelta(seconds=120),
                started_at=now - timedelta(hours=1),
            )
        )
        await s.commit()
    res = await client.get("/api/vision/status")
    data = res.json()
    assert data["active"] is False
    assert data["seconds_since_seen"] is not None
    assert data["seconds_since_seen"] >= 60


async def _seed_videos_with_proxies(
    sm: async_sessionmaker[AsyncSession], n: int
) -> str:
    """Seed n videos with a 'ready' proxy job — making them eligible for
    vision backfill."""
    inc_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    async with sm() as s:
        s.add(
            Incident(
                id=inc_id,
                name="case",
                case_number="",
                investigator="",
                notes="",
                created_at=base,
            )
        )
        for i in range(n):
            v = Video(
                id=new_id(),
                incident_id=inc_id,
                original_path=f"/data/incidents/{inc_id}/originals/v{i}.mp4",
                original_filename=f"v{i}.mp4",
                created_at=base + timedelta(seconds=i),
            )
            s.add(v)
            await s.flush()
            s.add(
                ProcessingJob(
                    video_id=v.id,
                    kind=JobKind.proxy,
                    status=JobStatus.ready,
                    progress=100,
                )
            )
        await s.commit()
    return inc_id


@pytest.mark.asyncio
async def test_backfill_status_lists_eligible_count(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    await _seed_videos_with_proxies(sessionmaker_, 5)
    res = await client.get("/api/backfill-status")
    data = res.json()
    assert "kinds" in data
    by_kind = {k["kind"]: k for k in data["kinds"]}
    assert "vision" in by_kind
    assert by_kind["vision"]["eligible"] == 5
    assert by_kind["vision"]["completed"] == 0
    assert by_kind["vision"]["pending"] == 0


@pytest.mark.asyncio
async def test_backfill_status_counts_completed_and_processing(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id = await _seed_videos_with_proxies(sessionmaker_, 3)
    # Add vision jobs in mixed states.
    async with sessionmaker_() as s:
        from sqlalchemy import select

        videos = (
            await s.execute(select(Video).where(Video.incident_id == inc_id))
        ).scalars().all()
        s.add(
            ProcessingJob(
                video_id=videos[0].id,
                kind=JobKind.vision,
                status=JobStatus.ready,
                progress=100,
            )
        )
        s.add(
            ProcessingJob(
                video_id=videos[1].id,
                kind=JobKind.vision,
                status=JobStatus.processing,
                progress=42,
            )
        )
        s.add(
            ProcessingJob(
                video_id=videos[2].id,
                kind=JobKind.vision,
                status=JobStatus.pending,
            )
        )
        await s.commit()

    res = await client.get("/api/backfill-status")
    data = res.json()
    by_kind = {k["kind"]: k for k in data["kinds"]}
    v = by_kind["vision"]
    assert v["completed"] == 1
    assert v["processing"] == 1
    assert v["pending"] == 1
    assert v["eligible"] == 3
