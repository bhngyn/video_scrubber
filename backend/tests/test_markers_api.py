"""Regression tests for /api/.../markers create/update validation.

Two layers of defense against unknown ``Marker.category`` values:

1. App-level: ``_assert_category_exists`` returns a clear 422 with the
   offending slug, so the frontend can surface a "category not found"
   message instead of a generic IntegrityError.
2. DB-level: migration ``0011_marker_category_fk`` adds a FK from
   ``markers.category`` to ``marker_categories.slug``. We rely on (1)
   for the user-visible error; (2) is the safety net.

CLAUDE.md flagged this gap; the tests below pin the (1) behavior so a
future refactor doesn't silently drop the validation.
"""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, AsyncSession

from video_explorer_common.db.models import Incident, Video, new_id


async def _make_video(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> str:
    async with sessionmaker_() as s:
        incident = Incident(
            id=new_id(), name="t", created_at=datetime.now(timezone.utc)
        )
        s.add(incident)
        video = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/x",
            original_filename="x.mp4",
            created_at=datetime.now(timezone.utc),
        )
        s.add(video)
        await s.commit()
        return video.id


@pytest.mark.asyncio
async def test_create_marker_unknown_category_returns_422(
    client: AsyncClient,
    seeded: None,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    video_id = await _make_video(sessionmaker_)
    res = await client.post(
        f"/api/videos/{video_id}/markers",
        json={
            "kind": "point",
            "start_frame": 10,
            "start_seconds": 0.333,
            "label": "x",
            "category": "no-such-category",
            "color": "#abcdef",
        },
    )
    assert res.status_code == 422, res.text
    detail = res.json()["detail"]
    assert "no-such-category" in detail


@pytest.mark.asyncio
async def test_create_marker_known_category_succeeds(
    client: AsyncClient,
    seeded: None,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    video_id = await _make_video(sessionmaker_)
    res = await client.post(
        f"/api/videos/{video_id}/markers",
        json={
            "kind": "point",
            "start_frame": 10,
            "start_seconds": 0.333,
            "label": "x",
            "category": "amber",
            "color": "#ffb224",
        },
    )
    assert res.status_code == 201, res.text
    assert res.json()["category"] == "amber"


@pytest.mark.asyncio
async def test_patch_marker_unknown_category_returns_422(
    client: AsyncClient,
    seeded: None,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    video_id = await _make_video(sessionmaker_)
    create = await client.post(
        f"/api/videos/{video_id}/markers",
        json={
            "kind": "point",
            "start_frame": 0,
            "start_seconds": 0.0,
            "label": "x",
            "category": "amber",
            "color": "#ffb224",
        },
    )
    assert create.status_code == 201
    marker_id = create.json()["id"]

    res = await client.patch(
        f"/api/markers/{marker_id}",
        json={"category": "still-not-real"},
    )
    assert res.status_code == 422, res.text
    assert "still-not-real" in res.json()["detail"]
