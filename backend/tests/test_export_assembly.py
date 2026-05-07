"""Golden + integration test for the assembly Premiere XML export.

Builds a small assembly with two videos, three segments across two tracks, and
one marker that falls inside one of the segments. Asserts the XML structure is
valid and the marker rebases correctly.
"""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import (
    Assembly,
    AssemblySegment,
    Incident,
    Marker,
    MarkerKind,
    Video,
    new_id,
)


@pytest.mark.asyncio
async def test_assembly_export_two_tracks_three_clips_one_marker(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The /export.xml endpoint refuses without HOST_DATA_ROOT (Premiere needs
    # absolute host paths so it can find the originals on the investigator's
    # machine). Set a stable value and bust the lru_cache so get_settings()
    # picks it up.
    monkeypatch.setenv("HOST_DATA_ROOT", "/host/data")
    get_settings.cache_clear()
    async with sessionmaker_() as s:
        incident = Incident(id=new_id(), name="case", created_at=datetime.now(timezone.utc))
        s.add(incident)
        v1 = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/data/incidents/i1/originals/v1.mp4",
            original_filename="v1.mp4",
            fps=30.0,
            frame_count=900,
            duration_seconds=30.0,
            width=1280,
            height=720,
            codec="h264",
            audio_codec="aac",
            created_at=datetime.now(timezone.utc),
        )
        v2 = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/data/incidents/i1/originals/v2.mp4",
            original_filename="v2.mp4",
            fps=30.0,
            frame_count=900,
            duration_seconds=30.0,
            width=1280,
            height=720,
            codec="h264",
            audio_codec="aac",
            created_at=datetime.now(timezone.utc),
        )
        s.add_all([v1, v2])

        # A marker on v1 within frames [60, 120). It should land inside the
        # first track-0 clip [0, 200) but NOT the track-1 clip on v2.
        m1 = Marker(
            id=new_id(),
            video_id=v1.id,
            kind=MarkerKind.point,
            start_frame=80,
            start_seconds=80 / 30.0,
            label="alpha",
            description="",
            category="amber",
            color="#ffb224",
        )
        s.add(m1)

        asm = Assembly(
            id=new_id(),
            incident_id=incident.id,
            name="cut",
            frame_rate=30.0,
            ntsc=False,
            created_at=datetime.now(timezone.utc),
        )
        s.add(asm)
        # Track 0: v1 [0, 200) at master 0; v2 [100, 300) at master 200
        s.add(
            AssemblySegment(
                id=new_id(),
                assembly_id=asm.id,
                video_id=v1.id,
                source_in_frame=0,
                source_out_frame=200,
                track_index=0,
                sequence_start_frame=0,
                label="opener",
                created_at=datetime.now(timezone.utc),
            )
        )
        s.add(
            AssemblySegment(
                id=new_id(),
                assembly_id=asm.id,
                video_id=v2.id,
                source_in_frame=100,
                source_out_frame=300,
                track_index=0,
                sequence_start_frame=200,
                label="middle",
                created_at=datetime.now(timezone.utc),
            )
        )
        # Track 1: v2 [400, 600) stacked at master 100
        s.add(
            AssemblySegment(
                id=new_id(),
                assembly_id=asm.id,
                video_id=v2.id,
                source_in_frame=400,
                source_out_frame=600,
                track_index=1,
                sequence_start_frame=100,
                label="overlay",
                created_at=datetime.now(timezone.utc),
            )
        )
        await s.commit()
        asm_id = asm.id

    res = await client.get(f"/api/assemblies/{asm_id}/export.xml")
    assert res.status_code == 200, res.text
    body = res.text
    # Sanity assertions on the structure
    assert "<sequence " in body
    assert "<track>" in body
    # Three clipitems total (two on V0, one on V1)
    assert body.count("<clipitem ") == 3
    # Sequence rate is 30 / non-NTSC
    assert "<timebase>30</timebase>" in body
    # The opener has the alpha marker rebased to source frame 80
    assert "<name>alpha</name>" in body
    # File pathurls reflect the originals
    assert "v1.mp4" in body
    assert "v2.mp4" in body
    # No marker on v2 segments (we only attached the v1 alpha marker)
    assert body.count("<marker>") == 1
    # Sequence duration covers the largest extent (V0 last clip ends at 400)
    assert "<duration>400</duration>" in body


@pytest.mark.asyncio
async def test_incident_export_includes_assembly_alongside_groups(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Existing incidents without assemblies still export correctly; adding an
    assembly appends an extra <sequence>."""
    monkeypatch.setenv("HOST_DATA_ROOT", "/host/data")
    get_settings.cache_clear()
    async with sessionmaker_() as s:
        incident = Incident(id=new_id(), name="i", created_at=datetime.now(timezone.utc))
        s.add(incident)
        v = Video(
            id=new_id(),
            incident_id=incident.id,
            original_path="/data/x/v.mp4",
            original_filename="v.mp4",
            fps=30.0,
            frame_count=300,
            duration_seconds=10.0,
            width=1280,
            height=720,
            codec="h264",
            audio_codec="",
            created_at=datetime.now(timezone.utc),
        )
        s.add(v)
        await s.commit()
        incident_id = incident.id
        video_id = v.id

    # Baseline: one stand-alone video sequence.
    baseline = (await client.get(f"/api/incidents/{incident_id}/export.xml")).text
    assert baseline.count("<sequence ") == 1

    # Add an assembly with one segment.
    asm = (await client.post(
        f"/api/incidents/{incident_id}/assemblies", json={"name": "cut"}
    )).json()
    await client.post(
        f"/api/assemblies/{asm['id']}/segments",
        json={
            "video_id": video_id,
            "source_in_frame": 0,
            "source_out_frame": 100,
            "track_index": 0,
            "sequence_start_frame": 0,
        },
    )

    after = (await client.get(f"/api/incidents/{incident_id}/export.xml")).text
    assert after.count("<sequence ") == 2
