"""Tests for embedding-based visual search.

The encoder isn't installed in CI, so we skip the actual embedding code
path and exercise the cosine-NN math directly with synthetic blobs.
"""
from __future__ import annotations

import struct
from datetime import datetime, timezone

import numpy as np
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    Video,
    VideoDetection,
    VideoFrameEmbedding,
    new_id,
)
from video_explorer_common.vision import embedding_dim

from app.services.visual_search import search_embedding_global


def _l2_normalize(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return v / n if n > 0 else v


def _vec_bytes(seed: int, dim: int = 384) -> bytes:
    """Deterministic L2-normalized vector encoded as float32 LE bytes."""
    rng = np.random.default_rng(seed)
    v = rng.standard_normal(dim).astype(np.float32)
    v = _l2_normalize(v)
    return v.astype("<f4").tobytes()


@pytest.mark.asyncio
async def test_returns_empty_on_clean_library(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker_() as s:
        out = await search_embedding_global(
            s,
            query_bytes=_vec_bytes(0),
            encoder="dinov2_vits14",
            embedding_dim=embedding_dim("dinov2_vits14"),
        )
    assert out.hits == []
    assert out.total_embeddings_scanned == 0


@pytest.mark.asyncio
async def test_finds_self_above_threshold(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id = new_id()
    vid_id = new_id()
    target = _vec_bytes(42)
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    async with sessionmaker_() as s:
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
        s.add(
            VideoFrameEmbedding(
                video_id=vid_id,
                frame_number=10,
                seconds=0.33,
                encoder="dinov2_vits14",
                embedding=target,
            )
        )
        await s.commit()

    async with sessionmaker_() as s:
        out = await search_embedding_global(
            s,
            query_bytes=target,
            encoder="dinov2_vits14",
            embedding_dim=embedding_dim("dinov2_vits14"),
            threshold=0.5,
        )
    assert len(out.hits) == 1
    hit = out.hits[0]
    assert hit.kind == "frame"
    assert hit.video_id == vid_id
    # Self-similarity for L2-normalized vectors is 1.0.
    assert abs(hit.similarity - 1.0) < 1e-3


@pytest.mark.asyncio
async def test_threshold_filters_unrelated_vectors(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id = new_id()
    vid_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    async with sessionmaker_() as s:
        s.add(Incident(id=inc_id, name="case", case_number="", investigator="", notes="", created_at=base))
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
        # Five unrelated random vectors.
        for i in range(5):
            s.add(
                VideoFrameEmbedding(
                    video_id=vid_id,
                    frame_number=i * 10,
                    seconds=float(i),
                    encoder="dinov2_vits14",
                    embedding=_vec_bytes(100 + i),
                )
            )
        await s.commit()

    async with sessionmaker_() as s:
        # Random query — most pairwise similarities of normalized random
        # vectors in 384-d are near 0 ± 1/sqrt(384) ≈ ±0.05.
        loose = await search_embedding_global(
            s,
            query_bytes=_vec_bytes(999),
            encoder="dinov2_vits14",
            embedding_dim=embedding_dim("dinov2_vits14"),
            threshold=-1.0,
        )
        tight = await search_embedding_global(
            s,
            query_bytes=_vec_bytes(999),
            encoder="dinov2_vits14",
            embedding_dim=embedding_dim("dinov2_vits14"),
            threshold=0.5,
        )
    assert len(loose.hits) == 5
    assert len(tight.hits) == 0


@pytest.mark.asyncio
async def test_class_filter_restricts_detections(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    inc_id = new_id()
    vid_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    target = _vec_bytes(42)
    async with sessionmaker_() as s:
        s.add(Incident(id=inc_id, name="case", case_number="", investigator="", notes="", created_at=base))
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
        s.add(
            VideoDetection(
                video_id=vid_id,
                frame_number=0,
                seconds=0.0,
                class_name="person",
                confidence=0.95,
                bbox_x=0.0,
                bbox_y=0.0,
                bbox_w=0.5,
                bbox_h=0.5,
                encoder="dinov2_vits14",
                embedding=target,
            )
        )
        s.add(
            VideoDetection(
                video_id=vid_id,
                frame_number=10,
                seconds=0.33,
                class_name="car",
                confidence=0.88,
                bbox_x=0.5,
                bbox_y=0.5,
                bbox_w=0.3,
                bbox_h=0.3,
                encoder="dinov2_vits14",
                embedding=target,
            )
        )
        await s.commit()

    async with sessionmaker_() as s:
        only_person = await search_embedding_global(
            s,
            query_bytes=target,
            encoder="dinov2_vits14",
            embedding_dim=embedding_dim("dinov2_vits14"),
            threshold=0.5,
            classes=("person",),
            include_frames=False,
        )
    assert len(only_person.hits) == 1
    assert only_person.hits[0].kind == "detection"
    assert only_person.hits[0].class_name == "person"


@pytest.mark.asyncio
async def test_returns_503_when_encoder_unavailable(client: AsyncClient) -> None:
    """Backend image without torch should fail loudly + clearly."""
    res = await client.post(
        "/api/visual-search/from-image",
        files={"image": ("x.jpg", b"\x00\x00\x00\x00", "image/jpeg")},
    )
    # Either 503 (deps missing — common in CI) or 400 (bad upload — would
    # mean torch IS installed and Pillow rejected the empty file). Both
    # are acceptable per-CI-shape outcomes; the wrong outcome would be a
    # 500 stack trace.
    assert res.status_code in (400, 503), res.text
