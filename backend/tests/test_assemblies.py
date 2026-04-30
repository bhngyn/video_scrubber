"""API tests for /api/assemblies and /api/assembly-segments."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    Marker,
    MarkerKind,
    Video,
    new_id,
)


async def _seed_incident_with_videos(
    sessionmaker_: async_sessionmaker[AsyncSession],
    *,
    fps: float = 30.0,
    frame_count: int = 9000,
) -> tuple[str, list[str]]:
    async with sessionmaker_() as s:
        incident = Incident(id=new_id(), name="case", created_at=datetime.now(timezone.utc))
        s.add(incident)
        v1 = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/data/incidents/x/originals/v1.mp4",
            original_filename="v1.mp4",
            fps=fps,
            frame_count=frame_count,
            duration_seconds=frame_count / fps,
            width=1920,
            height=1080,
            codec="h264",
            audio_codec="aac",
            created_at=datetime.now(timezone.utc),
        )
        v2 = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/data/incidents/x/originals/v2.mp4",
            original_filename="v2.mp4",
            fps=fps,
            frame_count=frame_count,
            duration_seconds=frame_count / fps,
            width=1920,
            height=1080,
            codec="h264",
            audio_codec="aac",
            created_at=datetime.now(timezone.utc),
        )
        s.add_all([v1, v2])
        await s.commit()
        return incident.id, [v1.id, v2.id]


@pytest.mark.asyncio
async def test_create_assembly_defaults_frame_rate_to_first_video_fps(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    incident_id, _videos = await _seed_incident_with_videos(sessionmaker_, fps=29.97)

    res = await client.post(
        f"/api/incidents/{incident_id}/assemblies",
        json={"name": "Final cut"},
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["name"] == "Final cut"
    assert abs(body["frame_rate"] - 29.97) < 0.001
    assert body["ntsc"] is False
    assert body["segments"] == []


@pytest.mark.asyncio
async def test_create_with_explicit_frame_rate_and_ntsc(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, _ = await _seed_incident_with_videos(sessionmaker_)
    res = await client.post(
        f"/api/incidents/{incident_id}/assemblies",
        json={"name": "X", "frame_rate": 24.0, "ntsc": True},
    )
    assert res.status_code == 201, res.text
    assert res.json()["frame_rate"] == 24.0
    assert res.json()["ntsc"] is True


@pytest.mark.asyncio
async def test_list_assemblies(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, _ = await _seed_incident_with_videos(sessionmaker_)
    await client.post(f"/api/incidents/{incident_id}/assemblies", json={"name": "A"})
    await client.post(f"/api/incidents/{incident_id}/assemblies", json={"name": "B"})
    res = await client.get(f"/api/incidents/{incident_id}/assemblies")
    assert res.status_code == 200
    items = res.json()
    assert len(items) == 2
    assert {a["name"] for a in items} == {"A", "B"}


@pytest.mark.asyncio
async def test_add_segment_validates_bounds(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, video_ids = await _seed_incident_with_videos(
        sessionmaker_, frame_count=1000
    )
    asm = (await client.post(
        f"/api/incidents/{incident_id}/assemblies", json={"name": "x"}
    )).json()

    # source_out beyond video length
    res = await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[0],
            "source_in_frame": 0,
            "source_out_frame": 5000,
            "track_index": 0,
            "sequence_start_frame": 0,
        },
    )
    assert res.status_code == 400
    assert "exceeds" in res.json()["detail"]

    # source_in >= source_out
    res = await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[0],
            "source_in_frame": 100,
            "source_out_frame": 100,
            "track_index": 0,
            "sequence_start_frame": 0,
        },
    )
    # Pydantic enforces ge=1 on source_out_frame, but 100>=100 is the in/out check.
    assert res.status_code == 400


@pytest.mark.asyncio
async def test_add_segment_rejects_overlap_same_track(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, video_ids = await _seed_incident_with_videos(sessionmaker_)
    asm = (await client.post(
        f"/api/incidents/{incident_id}/assemblies", json={"name": "x"}
    )).json()

    res1 = await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[0],
            "source_in_frame": 0,
            "source_out_frame": 300,
            "track_index": 0,
            "sequence_start_frame": 0,
        },
    )
    assert res1.status_code == 201

    # Overlaps on same track
    res2 = await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[1],
            "source_in_frame": 0,
            "source_out_frame": 300,
            "track_index": 0,
            "sequence_start_frame": 100,
        },
    )
    assert res2.status_code == 409
    assert "overlap" in res2.json()["detail"].lower()

    # Same range on a different track should succeed
    res3 = await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[1],
            "source_in_frame": 0,
            "source_out_frame": 300,
            "track_index": 1,
            "sequence_start_frame": 100,
        },
    )
    assert res3.status_code == 201


@pytest.mark.asyncio
async def test_add_segment_from_marker(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, video_ids = await _seed_incident_with_videos(sessionmaker_)

    async with sessionmaker_() as s:
        seg_marker = Marker(
            id=new_id(),
            video_id=video_ids[0],
            kind=MarkerKind.segment,
            start_frame=120,
            start_seconds=4.0,
            end_frame=300,
            end_seconds=10.0,
            label="entry",
            category="amber",
            color="#ffb224",
        )
        pt_marker = Marker(
            id=new_id(),
            video_id=video_ids[0],
            kind=MarkerKind.point,
            start_frame=500,
            start_seconds=16.6,
            label="ping",
            category="cyan",
            color="#4cc9f0",
        )
        s.add_all([seg_marker, pt_marker])
        await s.commit()
        seg_marker_id = seg_marker.id
        pt_marker_id = pt_marker.id

    asm = (await client.post(
        f"/api/incidents/{incident_id}/assemblies", json={"name": "x"}
    )).json()

    # Segment marker → success
    res = await client.post(
        f"/api/assemblies/{asm['id']}/segments/from-marker",
        json={"marker_id": seg_marker_id, "track_index": 0, "sequence_start_frame": 0},
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["source_in_frame"] == 120
    assert body["source_out_frame"] == 300
    assert body["label"] == "entry"

    # Point marker → 400
    res = await client.post(
        f"/api/assemblies/{asm['id']}/segments/from-marker",
        json={"marker_id": pt_marker_id, "track_index": 0, "sequence_start_frame": 400},
    )
    assert res.status_code == 400


@pytest.mark.asyncio
async def test_patch_segment_repositions_and_trims(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, video_ids = await _seed_incident_with_videos(sessionmaker_)
    asm = (await client.post(
        f"/api/incidents/{incident_id}/assemblies", json={"name": "x"}
    )).json()
    seg = (await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[0],
            "source_in_frame": 0,
            "source_out_frame": 300,
            "track_index": 0,
            "sequence_start_frame": 0,
        },
    )).json()

    res = await client.patch(
        f"/api/assembly-segments/{seg['id']}",
        json={"source_out_frame": 200, "sequence_start_frame": 50, "track_index": 1},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["source_out_frame"] == 200
    assert body["sequence_start_frame"] == 50
    assert body["track_index"] == 1


@pytest.mark.asyncio
async def test_delete_assembly_cascades(
    client: AsyncClient, sessionmaker_: async_sessionmaker[AsyncSession]
) -> None:
    incident_id, video_ids = await _seed_incident_with_videos(sessionmaker_)
    asm = (await client.post(
        f"/api/incidents/{incident_id}/assemblies", json={"name": "x"}
    )).json()
    await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_ids[0],
            "source_in_frame": 0,
            "source_out_frame": 300,
            "track_index": 0,
            "sequence_start_frame": 0,
        },
    )
    res = await client.delete(f"/api/assemblies/{asm['id']}")
    assert res.status_code == 204
    res = await client.get(f"/api/assemblies/{asm['id']}")
    assert res.status_code == 404
