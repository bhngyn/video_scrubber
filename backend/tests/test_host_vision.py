"""Tests for the internal /api/_internal/host-vision/* endpoints.

The host vision worker (``scripts/vision_worker_host.py``) hits these
endpoints to claim work and ship results. We don't actually run torch
in CI — the contract under test is the wire format and DB writes.
"""
from __future__ import annotations

import base64
from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    VideoDetection,
    VideoFrameEmbedding,
    WorkerHeartbeat,
    new_id,
)


async def _seed_with_pending_vision_job(
    sm: async_sessionmaker[AsyncSession],
) -> tuple[int, str]:
    inc_id = new_id()
    vid_id = new_id()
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
        s.add(
            Video(
                id=vid_id,
                incident_id=inc_id,
                original_path=f"/data/incidents/{inc_id}/originals/v.mp4",
                original_filename="v.mp4",
                fps=30.0,
                duration_seconds=10.0,
                created_at=base,
            )
        )
        job = ProcessingJob(video_id=vid_id, kind=JobKind.vision, status=JobStatus.pending)
        s.add(job)
        await s.flush()
        job_id = job.id
        await s.commit()
    return job_id, vid_id


@pytest.mark.asyncio
async def test_claim_returns_204_when_no_vision_jobs(client: AsyncClient) -> None:
    res = await client.post(
        "/api/_internal/host-vision/claim",
        json={"worker_id": "host/test/1"},
    )
    assert res.status_code == 204


@pytest.mark.asyncio
async def test_claim_marks_processing_and_returns_metadata(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    job_id, vid_id = await _seed_with_pending_vision_job(sessionmaker_)
    res = await client.post(
        "/api/_internal/host-vision/claim",
        json={"worker_id": "host/test/1"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["job_id"] == job_id
    assert body["video_id"] == vid_id
    assert body["fps"] == 30.0
    # Container-side proxy path is what the worker translates back to a host path.
    assert body["proxy_path_in_container"].endswith("/proxy.mp4")

    # Underlying row should now be processing + claimed by us.
    async with sessionmaker_() as s:
        job = await s.get(ProcessingJob, job_id)
        assert job is not None
        assert job.status == JobStatus.processing
        assert job.worker_id == "host/test/1"


@pytest.mark.asyncio
async def test_complete_writes_embeddings_and_detections(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    job_id, vid_id = await _seed_with_pending_vision_job(sessionmaker_)
    # Claim first so the job is in 'processing'.
    await client.post(
        "/api/_internal/host-vision/claim",
        json={"worker_id": "host/test/1"},
    )
    # Two synthetic embeddings.
    frame_emb = b"\x00\x00\x80?" * 96  # 96 floats of 1.0 = 384 bytes (vits14 dim)
    box_emb = b"\x00\x00\x00@" * 96
    payload = {
        "encoder": "dinov2_vits14",
        "samples": [
            {
                "frame_number": 30,
                "seconds": 1.0,
                "encoder": "dinov2_vits14",
                "embedding_b64": base64.b64encode(frame_emb).decode("ascii"),
                "detections": [
                    {
                        "class_name": "person",
                        "confidence": 0.92,
                        "bbox_x": 0.1,
                        "bbox_y": 0.2,
                        "bbox_w": 0.3,
                        "bbox_h": 0.4,
                        "embedding_b64": base64.b64encode(box_emb).decode("ascii"),
                    }
                ],
            },
            {
                "frame_number": 60,
                "seconds": 2.0,
                "encoder": "dinov2_vits14",
                "embedding_b64": base64.b64encode(frame_emb).decode("ascii"),
                "detections": [],
            },
        ],
    }
    res = await client.post(
        f"/api/_internal/host-vision/jobs/{job_id}/complete",
        json=payload,
    )
    assert res.status_code == 204, res.text

    async with sessionmaker_() as s:
        embs = (
            await s.execute(
                select(VideoFrameEmbedding).where(VideoFrameEmbedding.video_id == vid_id)
            )
        ).scalars().all()
        dets = (
            await s.execute(
                select(VideoDetection).where(VideoDetection.video_id == vid_id)
            )
        ).scalars().all()
        job = await s.get(ProcessingJob, job_id)

        assert len(embs) == 2
        assert {e.frame_number for e in embs} == {30, 60}
        assert all(e.encoder == "dinov2_vits14" for e in embs)
        assert all(e.embedding == frame_emb for e in embs)

        assert len(dets) == 1
        assert dets[0].class_name == "person"
        assert dets[0].confidence == pytest.approx(0.92)
        assert dets[0].embedding == box_emb

        assert job is not None
        assert job.status == JobStatus.ready
        assert job.progress == 100
        assert job.finished_at is not None


@pytest.mark.asyncio
async def test_progress_updates_stage_and_detail(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    job_id, _ = await _seed_with_pending_vision_job(sessionmaker_)
    await client.post(
        "/api/_internal/host-vision/claim",
        json={"worker_id": "host/test/1"},
    )
    res = await client.post(
        f"/api/_internal/host-vision/jobs/{job_id}/progress",
        json={"progress": 47, "stage": "embedding", "progress_detail": "312/600 frames"},
    )
    assert res.status_code == 204, res.text

    async with sessionmaker_() as s:
        job = await s.get(ProcessingJob, job_id)
        assert job is not None
        assert job.progress == 47
        assert job.stage == "embedding"
        assert job.progress_detail == "312/600 frames"


@pytest.mark.asyncio
async def test_failed_marks_failed_with_truncated_error(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    job_id, _ = await _seed_with_pending_vision_job(sessionmaker_)
    await client.post(
        "/api/_internal/host-vision/claim",
        json={"worker_id": "host/test/1"},
    )
    res = await client.post(
        f"/api/_internal/host-vision/jobs/{job_id}/failed",
        json={"error": "X" * 5000},
    )
    assert res.status_code == 204, res.text

    async with sessionmaker_() as s:
        job = await s.get(ProcessingJob, job_id)
        assert job is not None
        assert job.status == JobStatus.failed
        assert job.error is not None and len(job.error) <= 4000


@pytest.mark.asyncio
async def test_heartbeat_upserts_per_host(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    res = await client.post(
        "/api/_internal/host-vision/heartbeat",
        json={
            "worker_kind": "vision",
            "host": "macbook-1.local",
            "pid": 12345,
            "info": '{"device": "mps"}',
        },
    )
    assert res.status_code == 204
    res = await client.post(
        "/api/_internal/host-vision/heartbeat",
        json={"worker_kind": "vision", "host": "macbook-1.local", "pid": 12346},
    )
    assert res.status_code == 204

    async with sessionmaker_() as s:
        rows = (
            await s.execute(
                select(WorkerHeartbeat).where(WorkerHeartbeat.host == "macbook-1.local")
            )
        ).scalars().all()
        # Single row per (kind, host) — second call should have UPDATEd it.
        assert len(rows) == 1
        assert rows[0].pid == 12346
        # First-call info is preserved when second call omits it.
        assert rows[0].info == '{"device": "mps"}'


@pytest.mark.asyncio
async def test_reconcile_resets_host_vision_only(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    job_id, _ = await _seed_with_pending_vision_job(sessionmaker_)
    async with sessionmaker_() as s:
        job = await s.get(ProcessingJob, job_id)
        assert job is not None
        job.status = JobStatus.processing
        job.worker_id = "host/test/1"
        await s.commit()

    res = await client.post(
        "/api/_internal/host-vision/reconcile-stale",
        json={"worker_id_prefix": "host/"},
    )
    assert res.status_code == 200
    assert res.json()["reset"] == 1

    async with sessionmaker_() as s:
        job = await s.get(ProcessingJob, job_id)
        assert job is not None
        assert job.status == JobStatus.pending
        assert job.worker_id is None
