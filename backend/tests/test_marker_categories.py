"""API tests for /api/marker-categories."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, AsyncSession

from video_explorer_common.db.models import Marker, MarkerCategory, MarkerKind, Video, Incident, new_id

from app.api.marker_categories import _slugify


def test_slugify_basic() -> None:
    assert _slugify("Suspect") == "suspect"
    assert _slugify("Person of Interest") == "person-of-interest"
    assert _slugify("  Vehicle / Car  ") == "vehicle-car"
    assert _slugify("!!!") == "category"
    assert _slugify("Color #1") == "color-1"


@pytest.mark.asyncio
async def test_list_seeded(client: AsyncClient, seeded: None) -> None:
    res = await client.get("/api/marker-categories")
    assert res.status_code == 200
    data = res.json()
    assert len(data) == 8
    assert data[0]["slug"] == "red"
    assert data[2]["slug"] == "amber"
    assert data[2]["color"] == "#ffb224"
    assert [c["sort_order"] for c in data] == list(range(8))


@pytest.mark.asyncio
async def test_create_assigns_slug_and_sort_order(
    client: AsyncClient, seeded: None
) -> None:
    res = await client.post(
        "/api/marker-categories",
        json={"label": "Suspect", "color": "#112233"},
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["slug"] == "suspect"
    assert body["label"] == "Suspect"
    assert body["color"] == "#112233"
    assert body["sort_order"] == 8  # appended after the 8 seeded


@pytest.mark.asyncio
async def test_create_slug_collision_appends_suffix(
    client: AsyncClient, seeded: None
) -> None:
    # "Red" already exists from seed → slug "red"
    res = await client.post(
        "/api/marker-categories",
        json={"label": "Red", "color": "#aa0000"},
    )
    assert res.status_code == 201
    assert res.json()["slug"] == "red-2"

    res2 = await client.post(
        "/api/marker-categories",
        json={"label": "RED", "color": "#bb0000"},
    )
    assert res2.status_code == 201
    assert res2.json()["slug"] == "red-3"


@pytest.mark.asyncio
async def test_patch_color_propagates_to_markers(
    client: AsyncClient,
    seeded: None,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    # Set up an incident, video, and a marker using the "amber" category.
    async with sessionmaker_() as s:
        incident = Incident(id=new_id(), name="t", created_at=datetime.now(timezone.utc))
        s.add(incident)
        video = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/x",
            original_filename="x.mp4",
            created_at=datetime.now(timezone.utc),
        )
        s.add(video)
        marker = Marker(
            id=new_id(),
            video_id=video.id,
            kind=MarkerKind.point,
            start_frame=0,
            start_seconds=0.0,
            label="m",
            category="amber",
            color="#ffb224",
        )
        s.add(marker)
        await s.commit()
        marker_id = marker.id

    # Find the amber category and patch its color.
    listing = (await client.get("/api/marker-categories")).json()
    amber = next(c for c in listing if c["slug"] == "amber")
    res = await client.patch(
        f"/api/marker-categories/{amber['id']}",
        json={"color": "#00ff00"},
    )
    assert res.status_code == 200
    assert res.json()["color"] == "#00ff00"

    # Marker color should now be the new color (bulk update).
    async with sessionmaker_() as s:
        refreshed = await s.get(Marker, marker_id)
        assert refreshed is not None
        assert refreshed.color == "#00ff00"


@pytest.mark.asyncio
async def test_patch_label_does_not_touch_markers(
    client: AsyncClient,
    seeded: None,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker_() as s:
        incident = Incident(id=new_id(), name="t", created_at=datetime.now(timezone.utc))
        s.add(incident)
        video = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/x",
            original_filename="x.mp4",
            created_at=datetime.now(timezone.utc),
        )
        s.add(video)
        marker = Marker(
            id=new_id(),
            video_id=video.id,
            kind=MarkerKind.point,
            start_frame=0,
            start_seconds=0.0,
            label="m",
            category="green",
            color="#46a758",
        )
        s.add(marker)
        await s.commit()
        marker_id = marker.id

    listing = (await client.get("/api/marker-categories")).json()
    green = next(c for c in listing if c["slug"] == "green")
    res = await client.patch(
        f"/api/marker-categories/{green['id']}",
        json={"label": "Verdant"},
    )
    assert res.status_code == 200
    assert res.json()["label"] == "Verdant"
    assert res.json()["slug"] == "green"  # slug unchanged

    async with sessionmaker_() as s:
        refreshed = await s.get(Marker, marker_id)
        assert refreshed is not None
        assert refreshed.color == "#46a758"  # unchanged


@pytest.mark.asyncio
async def test_delete_in_use_returns_409(
    client: AsyncClient,
    seeded: None,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker_() as s:
        incident = Incident(id=new_id(), name="t", created_at=datetime.now(timezone.utc))
        s.add(incident)
        video = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/x",
            original_filename="x.mp4",
            created_at=datetime.now(timezone.utc),
        )
        s.add(video)
        for i in range(3):
            s.add(
                Marker(
                    id=new_id(),
                    video_id=video.id,
                    kind=MarkerKind.point,
                    start_frame=i,
                    start_seconds=float(i),
                    label=f"m{i}",
                    category="violet",
                    color="#8e4ec6",
                )
            )
        await s.commit()

    listing = (await client.get("/api/marker-categories")).json()
    violet = next(c for c in listing if c["slug"] == "violet")
    res = await client.delete(f"/api/marker-categories/{violet['id']}")
    assert res.status_code == 409
    detail = res.json()["detail"]
    assert detail["marker_count"] == 3
    assert detail["slug"] == "violet"

    # Category is still present.
    async with sessionmaker_() as s:
        still = await s.get(MarkerCategory, violet["id"])
        assert still is not None


@pytest.mark.asyncio
async def test_delete_unused_succeeds(
    client: AsyncClient, seeded: None, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    listing = (await client.get("/api/marker-categories")).json()
    pink = next(c for c in listing if c["slug"] == "pink")
    res = await client.delete(f"/api/marker-categories/{pink['id']}")
    assert res.status_code == 204

    async with sessionmaker_() as s:
        gone = await s.get(MarkerCategory, pink["id"])
        assert gone is None


@pytest.mark.asyncio
async def test_create_validates_color(client: AsyncClient, seeded: None) -> None:
    res = await client.post(
        "/api/marker-categories",
        json={"label": "Bad", "color": "not-a-hex"},
    )
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_patch_unknown_returns_404(client: AsyncClient, seeded: None) -> None:
    res = await client.patch(
        "/api/marker-categories/00000000-0000-0000-0000-000000000000",
        json={"label": "X"},
    )
    assert res.status_code == 404
