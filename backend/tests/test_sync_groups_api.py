"""Tests for /api/.../sync-groups offset bounds.

``SyncMember.offset_frames`` is the per-lane shift in frames relative to
the group's t=0. Negative is valid (the lane started recording earlier).
We bound the magnitude at INT32_MAX, defensively — Python ints have no
native cap, but downstream consumers (Premiere XML integer fields, the
JS Number used by the timeline) can't tolerate arbitrary scale.
"""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, AsyncSession

from video_explorer_common.db.models import Incident, Video, new_id


_INT32_MAX = 2_147_483_647


async def _make_incident_with_video(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> tuple[str, str]:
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
        return incident.id, video.id


@pytest.mark.asyncio
async def test_create_sync_group_with_extreme_offset_rejected(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    incident_id, video_id = await _make_incident_with_video(sessionmaker_)
    res = await client.post(
        f"/api/incidents/{incident_id}/sync-groups",
        json={
            "name": "g",
            "members": [
                {"video_id": video_id, "offset_frames": _INT32_MAX + 1},
            ],
        },
    )
    assert res.status_code == 422, res.text


@pytest.mark.asyncio
async def test_create_sync_group_negative_offset_allowed(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    incident_id, video_id = await _make_incident_with_video(sessionmaker_)
    res = await client.post(
        f"/api/incidents/{incident_id}/sync-groups",
        json={
            "name": "g",
            "members": [
                {"video_id": video_id, "offset_frames": -1234},
            ],
        },
    )
    assert res.status_code == 201, res.text
    assert res.json()["members"][0]["offset_frames"] == -1234


@pytest.mark.asyncio
async def test_patch_member_extreme_offset_rejected(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    incident_id, video_id = await _make_incident_with_video(sessionmaker_)
    create = await client.post(
        f"/api/incidents/{incident_id}/sync-groups",
        json={
            "name": "g",
            "members": [{"video_id": video_id, "offset_frames": 0}],
        },
    )
    assert create.status_code == 201, create.text
    member_id = create.json()["members"][0]["id"]

    res = await client.patch(
        f"/api/sync-members/{member_id}",
        json={"offset_frames": -(_INT32_MAX + 5)},
    )
    assert res.status_code == 422, res.text
