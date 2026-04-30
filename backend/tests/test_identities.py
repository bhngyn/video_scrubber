"""Tests for identity CRUD + auto-clusters.

The auto-clusterer is exercised over synthetic embeddings — no torch
dependency, just numpy / sqlalchemy.
"""
from __future__ import annotations

from datetime import datetime, timezone

import numpy as np
import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Identity,
    IdentityMember,
    Incident,
    Video,
    VideoDetection,
    new_id,
)


def _vec_bytes(seed: int, dim: int = 384) -> bytes:
    rng = np.random.default_rng(seed)
    v = rng.standard_normal(dim).astype(np.float32)
    n = float(np.linalg.norm(v))
    if n > 0:
        v = v / n
    return v.astype("<f4").tobytes()


async def _seed_incident_with_detections(
    sm: async_sessionmaker[AsyncSession],
    *,
    n_detections_in_cluster: int = 4,
    n_unrelated: int = 3,
) -> tuple[str, str, list[int]]:
    """Seed an incident with a tight cluster of detections that share a
    common embedding (cosine ≈ 1.0) plus unrelated ones."""
    inc_id = new_id()
    vid_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    cluster_ids: list[int] = []
    target = _vec_bytes(42)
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
        s.add(
            Video(
                id=vid_id,
                incident_id=inc_id,
                original_path="x",
                original_filename="v.mp4",
                fps=30.0,
                created_at=base,
            )
        )
        for i in range(n_detections_in_cluster):
            d = VideoDetection(
                video_id=vid_id,
                frame_number=i * 30,
                seconds=float(i),
                class_name="person",
                confidence=0.9,
                bbox_x=0.1 * i,
                bbox_y=0.0,
                bbox_w=0.2,
                bbox_h=0.5,
                encoder="dinov2_vits14",
                embedding=target,
            )
            s.add(d)
            await s.flush()
            cluster_ids.append(d.id)
        for i in range(n_unrelated):
            s.add(
                VideoDetection(
                    video_id=vid_id,
                    frame_number=1000 + i * 30,
                    seconds=30.0 + float(i),
                    class_name="person",
                    confidence=0.8,
                    bbox_x=0.5,
                    bbox_y=0.5,
                    bbox_w=0.2,
                    bbox_h=0.3,
                    encoder="dinov2_vits14",
                    embedding=_vec_bytes(900 + i),
                )
            )
        await s.commit()
    return inc_id, vid_id, cluster_ids


@pytest.mark.asyncio
async def test_create_list_and_delete_identity(client: AsyncClient) -> None:
    # New incident.
    inc = (await client.post("/api/incidents", json={"name": "case"})).json()
    res = await client.post(
        f"/api/incidents/{inc['id']}/identities",
        json={"label": "Officer Blue Jacket A"},
    )
    assert res.status_code == 201, res.text
    ident = res.json()
    assert ident["label"] == "Officer Blue Jacket A"
    assert ident["kind"] == "person"
    assert ident["member_count"] == 0

    res = await client.get(f"/api/incidents/{inc['id']}/identities")
    assert len(res.json()) == 1

    res = await client.delete(f"/api/identities/{ident['id']}")
    assert res.status_code == 204
    res = await client.get(f"/api/incidents/{inc['id']}/identities")
    assert res.json() == []


@pytest.mark.asyncio
async def test_assign_members_moves_from_other_identity(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id, _, det_ids = await _seed_incident_with_detections(sessionmaker_)
    ident_a = (
        await client.post(
            f"/api/incidents/{inc_id}/identities", json={"label": "A"}
        )
    ).json()
    ident_b = (
        await client.post(
            f"/api/incidents/{inc_id}/identities", json={"label": "B"}
        )
    ).json()

    # Assign two detections to A.
    res = await client.post(
        f"/api/identities/{ident_a['id']}/members",
        json={"detection_ids": det_ids[:2], "source": "manual"},
    )
    body = res.json()
    assert body["added"] == 2
    assert body["moved"] == 0

    # Move one from A to B; the other to B fresh.
    res = await client.post(
        f"/api/identities/{ident_b['id']}/members",
        json={"detection_ids": [det_ids[0], det_ids[2]], "source": "manual"},
    )
    body = res.json()
    assert body["moved"] == 1  # det_ids[0] was in A
    assert body["added"] == 1  # det_ids[2] was unassigned

    # B should now have 2 members; A should have 1.
    res_a = (await client.get(f"/api/identities/{ident_a['id']}")).json()
    res_b = (await client.get(f"/api/identities/{ident_b['id']}")).json()
    assert res_a["identity"]["member_count"] == 1
    assert res_b["identity"]["member_count"] == 2


@pytest.mark.asyncio
async def test_locked_identity_rejects_membership_changes(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id, _, det_ids = await _seed_incident_with_detections(sessionmaker_)
    ident = (
        await client.post(
            f"/api/incidents/{inc_id}/identities", json={"label": "A"}
        )
    ).json()
    await client.post(
        f"/api/identities/{ident['id']}/members",
        json={"detection_ids": det_ids[:1]},
    )
    # Lock.
    await client.patch(f"/api/identities/{ident['id']}", json={"locked": True})
    # Now attempts to assign should 409.
    res = await client.post(
        f"/api/identities/{ident['id']}/members",
        json={"detection_ids": det_ids[1:2]},
    )
    assert res.status_code == 409


@pytest.mark.asyncio
async def test_auto_clusters_groups_target_set(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id, _, cluster_ids = await _seed_incident_with_detections(
        sessionmaker_, n_detections_in_cluster=4, n_unrelated=3
    )
    res = await client.get(
        f"/api/incidents/{inc_id}/auto-clusters",
        params={"threshold": 0.95},
    )
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["total_detections"] == 7
    # The four target detections share an exact embedding → one cluster.
    cluster_with_targets = next(
        c for c in data["clusters"] if len(c["members"]) == 4
    )
    member_dids = {m["detection_id"] for m in cluster_with_targets["members"]}
    assert member_dids == set(cluster_ids)
    # Three unrelated → singletons.
    assert len(data["singletons"]) == 3


@pytest.mark.asyncio
async def test_detections_at_frame_includes_identity_metadata(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id, vid_id, det_ids = await _seed_incident_with_detections(
        sessionmaker_, n_detections_in_cluster=2, n_unrelated=0
    )
    ident = (
        await client.post(
            f"/api/incidents/{inc_id}/identities",
            json={"label": "Subject", "color": "#ff0000"},
        )
    ).json()
    await client.post(
        f"/api/identities/{ident['id']}/members",
        json={"detection_ids": det_ids[:1]},
    )

    # Detection 0 is at frame 0; its identity_label should come back.
    res = await client.get(
        f"/api/videos/{vid_id}/detections",
        params={"frame": 0, "radius": 10},
    )
    data = res.json()
    matched = [d for d in data["detections"] if d["detection_id"] == det_ids[0]]
    assert len(matched) == 1
    assert matched[0]["identity_label"] == "Subject"
    assert matched[0]["identity_color"] == "#ff0000"


@pytest.mark.asyncio
async def test_exclusion_skips_already_excluded(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id, _, det_ids = await _seed_incident_with_detections(sessionmaker_)
    ident = (
        await client.post(
            f"/api/incidents/{inc_id}/identities", json={"label": "A"}
        )
    ).json()
    res = await client.post(
        f"/api/identities/{ident['id']}/exclusions",
        json={"detection_ids": [det_ids[0], det_ids[1]]},
    )
    assert res.json() == {"added": 2, "skipped": 0}
    # Re-add one — should be skipped.
    res = await client.post(
        f"/api/identities/{ident['id']}/exclusions",
        json={"detection_ids": [det_ids[1], det_ids[2]]},
    )
    assert res.json() == {"added": 1, "skipped": 1}
