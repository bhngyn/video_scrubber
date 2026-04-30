"""Tests for the per-incident duplicates endpoint."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import Incident, Video, new_id


async def _seed_incident_with_hashes(
    sm: async_sessionmaker[AsyncSession],
    hashes: list[str | None],
) -> tuple[str, list[str]]:
    async with sm() as s:
        inc = Incident(id=new_id(), name="case", created_at=datetime.now(timezone.utc))
        s.add(inc)
        ids: list[str] = []
        for i, h in enumerate(hashes):
            v = Video(
                id=new_id(),
                incident_id=inc.id,
                original_path=f"/data/incidents/x/originals/v{i}.mp4",
                original_filename=f"v{i}.mp4",
                original_hash=h,
                fps=30.0,
                frame_count=900,
                duration_seconds=30.0,
                width=1920,
                height=1080,
                codec="h264",
                created_at=datetime.now(timezone.utc),
            )
            s.add(v)
            ids.append(v.id)
        await s.commit()
        return inc.id, ids


@pytest.mark.asyncio
async def test_duplicates_404_for_unknown_incident(client: AsyncClient):
    res = await client.get("/api/incidents/does-not-exist/duplicates")
    assert res.status_code == 404


@pytest.mark.asyncio
async def test_duplicates_empty_when_no_videos(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, _ = await _seed_incident_with_hashes(sessionmaker_, [])
    res = await client.get(f"/api/incidents/{inc}/duplicates")
    assert res.status_code == 200
    body = res.json()
    assert body["incident_id"] == inc
    assert body["groups"] == []


@pytest.mark.asyncio
async def test_duplicates_empty_when_all_distinct(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, _ = await _seed_incident_with_hashes(sessionmaker_, ["a" * 64, "b" * 64, "c" * 64])
    res = await client.get(f"/api/incidents/{inc}/duplicates")
    assert res.status_code == 200
    assert res.json()["groups"] == []


@pytest.mark.asyncio
async def test_duplicates_finds_one_pair(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    same = "d" * 64
    inc, [a, b, _c] = await _seed_incident_with_hashes(
        sessionmaker_, [same, same, "e" * 64]
    )
    res = await client.get(f"/api/incidents/{inc}/duplicates")
    assert res.status_code == 200
    body = res.json()
    assert len(body["groups"]) == 1
    grp = body["groups"][0]
    assert grp["original_hash"] == same
    assert {v["id"] for v in grp["videos"]} == {a, b}


@pytest.mark.asyncio
async def test_duplicates_ignores_null_hashes(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Two videos with NULL hashes (hash job pending) shouldn't be reported as
    duplicates — null isn't equal to null in this context."""
    inc, _ = await _seed_incident_with_hashes(sessionmaker_, [None, None])
    res = await client.get(f"/api/incidents/{inc}/duplicates")
    assert res.status_code == 200
    assert res.json()["groups"] == []


@pytest.mark.asyncio
async def test_duplicates_finds_multiple_groups(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    h1 = "1" * 64
    h2 = "2" * 64
    inc, _ = await _seed_incident_with_hashes(
        sessionmaker_, [h1, h1, h2, h2, "3" * 64]
    )
    res = await client.get(f"/api/incidents/{inc}/duplicates")
    body = res.json()
    assert len(body["groups"]) == 2
    by_hash = {g["original_hash"]: g for g in body["groups"]}
    assert len(by_hash[h1]["videos"]) == 2
    assert len(by_hash[h2]["videos"]) == 2
