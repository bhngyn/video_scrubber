"""Cosine-similarity nearest-neighbor over the embedding library.

Brute-force in NumPy. At v1 scale (50 incidents × 50 videos × 600
samples × ~5 box-embeddings/frame ≈ 7.5M vectors of 384 floats each)
that's ~12 GB — too big to fit comfortably in RAM at the upper bound.
At realistic scale (single investigator with a few dozen incidents,
600-1200 vectors each, ~50k total) we're at ~76 MB — fine.

Defer FAISS / HNSW until we have evidence the brute-force is hurting.
The same posture as ``scene_matches.py`` and ``reverse_phash.py``.

The query is a *raw embedding bytes* float32 LE blob, exactly as
produced by ``encoder.embed()``. Callers are expected to have already
embedded their image — this service does only the math + DB.
"""
from __future__ import annotations

import time
from dataclasses import dataclass

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import (
    Incident,
    Video,
    VideoDetection,
    VideoFrameEmbedding,
)

from app.schemas.visual_search import VisualSearchHit, VisualSearchResults


DEFAULT_THRESHOLD = 0.50
DEFAULT_TOP_K = 30
MAX_TOP_K = 200


@dataclass(slots=True)
class _SearchSpec:
    encoder: str
    threshold: float
    top_k: int
    exclude_video_id: str | None
    classes: tuple[str, ...] | None
    include_frames: bool
    include_detections: bool


def _query_to_array(query_bytes: bytes, expected_dim: int | None = None) -> np.ndarray:
    arr = np.frombuffer(query_bytes, dtype="<f4")
    if expected_dim is not None and arr.size != expected_dim:
        raise ValueError(
            f"query embedding has {arr.size} floats, expected {expected_dim}"
        )
    n = float(np.linalg.norm(arr))
    if n > 0:
        arr = arr / n
    return arr.astype(np.float32, copy=False)


async def _fetch_frame_pool(
    session: AsyncSession, encoder: str, exclude_video_id: str | None
):
    stmt = (
        select(
            VideoFrameEmbedding.video_id,
            VideoFrameEmbedding.frame_number,
            VideoFrameEmbedding.seconds,
            VideoFrameEmbedding.embedding,
            Video.original_filename,
            Video.incident_id,
            Incident.name,
        )
        .join(Video, Video.id == VideoFrameEmbedding.video_id)
        .join(Incident, Incident.id == Video.incident_id)
        .where(VideoFrameEmbedding.encoder == encoder)
    )
    if exclude_video_id:
        stmt = stmt.where(VideoFrameEmbedding.video_id != exclude_video_id)
    res = await session.execute(stmt)
    return res.all()


async def _fetch_detection_pool(
    session: AsyncSession,
    encoder: str,
    exclude_video_id: str | None,
    classes: tuple[str, ...] | None,
):
    stmt = (
        select(
            VideoDetection.id,
            VideoDetection.video_id,
            VideoDetection.frame_number,
            VideoDetection.seconds,
            VideoDetection.class_name,
            VideoDetection.bbox_x,
            VideoDetection.bbox_y,
            VideoDetection.bbox_w,
            VideoDetection.bbox_h,
            VideoDetection.embedding,
            Video.original_filename,
            Video.incident_id,
            Incident.name,
        )
        .join(Video, Video.id == VideoDetection.video_id)
        .join(Incident, Incident.id == Video.incident_id)
        .where(VideoDetection.encoder == encoder)
    )
    if exclude_video_id:
        stmt = stmt.where(VideoDetection.video_id != exclude_video_id)
    if classes:
        stmt = stmt.where(VideoDetection.class_name.in_(classes))
    res = await session.execute(stmt)
    return res.all()


def _stack_blobs(blobs, dim: int) -> np.ndarray:
    """Stack a sequence of float32-LE byte blobs into an (N, dim) array.

    Embeddings produced by the worker / host worker are already
    L2-normalized and in float32 LE, so we can mmap-style copy them
    straight into the matrix.
    """
    if not blobs:
        return np.zeros((0, dim), dtype=np.float32)
    out = np.empty((len(blobs), dim), dtype=np.float32)
    for i, b in enumerate(blobs):
        # Defensive: a row whose blob isn't ``dim`` floats was written by a
        # different encoder build — silently skip rather than corrupt the
        # whole matrix. The ``encoder`` filter on the SELECT should have
        # already kept these out, so this is belt-and-suspenders.
        arr = np.frombuffer(b, dtype="<f4")
        if arr.size != dim:
            out[i] = 0.0
        else:
            out[i] = arr
    return out


async def search_embedding_global(
    session: AsyncSession,
    *,
    query_bytes: bytes,
    encoder: str,
    embedding_dim: int,
    threshold: float = DEFAULT_THRESHOLD,
    top_k: int = DEFAULT_TOP_K,
    exclude_video_id: str | None = None,
    classes: tuple[str, ...] | None = None,
    include_frames: bool = True,
    include_detections: bool = True,
) -> VisualSearchResults:
    """Cosine-similarity nearest neighbors over both pools."""
    started = time.monotonic()
    threshold = max(-1.0, min(1.0, float(threshold)))
    top_k = max(1, min(MAX_TOP_K, int(top_k)))

    query = _query_to_array(query_bytes, expected_dim=embedding_dim)

    frame_rows = (
        await _fetch_frame_pool(session, encoder, exclude_video_id)
        if include_frames
        else []
    )
    det_rows = (
        await _fetch_detection_pool(session, encoder, exclude_video_id, classes)
        if include_detections
        else []
    )

    total_scanned = len(frame_rows) + len(det_rows)
    if total_scanned == 0:
        return VisualSearchResults(
            threshold=threshold,
            total_embeddings_scanned=0,
            elapsed_ms=int((time.monotonic() - started) * 1000),
            encoder=encoder,
            hits=[],
        )

    hits: list[tuple[float, str, dict]] = []  # (similarity, source-tag, raw)

    if frame_rows:
        frame_mat = _stack_blobs([r[3] for r in frame_rows], embedding_dim)
        sims = frame_mat @ query
        keep = np.where(sims >= threshold)[0]
        for i in keep:
            r = frame_rows[int(i)]
            hits.append(
                (
                    float(sims[int(i)]),
                    "frame",
                    {
                        "incident_id": str(r[5]),
                        "incident_name": str(r[6]),
                        "video_id": str(r[0]),
                        "original_filename": str(r[4]),
                        "frame_number": int(r[1]),
                        "seconds": float(r[2]),
                    },
                )
            )

    if det_rows:
        det_mat = _stack_blobs([r[9] for r in det_rows], embedding_dim)
        sims = det_mat @ query
        keep = np.where(sims >= threshold)[0]
        for i in keep:
            r = det_rows[int(i)]
            hits.append(
                (
                    float(sims[int(i)]),
                    "detection",
                    {
                        "incident_id": str(r[11]),
                        "incident_name": str(r[12]),
                        "video_id": str(r[1]),
                        "original_filename": str(r[10]),
                        "frame_number": int(r[2]),
                        "seconds": float(r[3]),
                        "class_name": str(r[4]),
                        "detection_id": int(r[0]),
                        "bbox_x": float(r[5]),
                        "bbox_y": float(r[6]),
                        "bbox_w": float(r[7]),
                        "bbox_h": float(r[8]),
                    },
                )
            )

    # Sort descending by similarity; truncate to top_k.
    hits.sort(key=lambda h: h[0], reverse=True)
    hits = hits[:top_k]

    out: list[VisualSearchHit] = []
    for sim, kind, raw in hits:
        out.append(
            VisualSearchHit(
                similarity=sim,
                kind=kind,
                **raw,
            )
        )

    return VisualSearchResults(
        threshold=threshold,
        total_embeddings_scanned=total_scanned,
        elapsed_ms=int((time.monotonic() - started) * 1000),
        encoder=encoder,
        hits=out,
    )


__all__ = [
    "DEFAULT_THRESHOLD",
    "DEFAULT_TOP_K",
    "MAX_TOP_K",
    "search_embedding_global",
]
