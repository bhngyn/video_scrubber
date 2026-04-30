"""Schemas for embedding-based visual search.

Distinct from ``phash_search``: phash is per-frame DCT hashing (cheap,
exact-shot matches); visual search is per-frame DINOv2 embedding cosine
similarity (semantic, "looks like" matches). The two are surfaced
together via the multi-mode reverse-search UI in phase 8.
"""
from __future__ import annotations

from pydantic import BaseModel, Field


class VisualSearchHit(BaseModel):
    """One ranked match in a cross-incident embedding search."""

    incident_id: str
    incident_name: str
    video_id: str
    original_filename: str
    frame_number: int
    seconds: float
    # Cosine similarity in [-1, 1]; for L2-normalized embeddings,
    # higher = more similar. Surfaced raw so the UI can render its own
    # thresholds without re-deriving them.
    similarity: float = Field(..., ge=-1.0, le=1.0)
    # Source: was the hit a per-frame embedding or a per-detection
    # embedding (with a class)? UI uses this to decide "matched the
    # whole frame" vs "matched a detected person/car".
    kind: str  # "frame" | "detection"
    # Only set when kind == "detection".
    class_name: str | None = None
    detection_id: int | None = None
    bbox_x: float | None = None
    bbox_y: float | None = None
    bbox_w: float | None = None
    bbox_h: float | None = None


class VisualSearchResults(BaseModel):
    threshold: float = Field(
        ..., ge=-1.0, le=1.0, description="Min cosine similarity for a hit."
    )
    total_embeddings_scanned: int
    elapsed_ms: int
    encoder: str
    hits: list[VisualSearchHit]
