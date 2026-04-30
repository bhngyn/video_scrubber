from __future__ import annotations

from pydantic import BaseModel, Field


class SceneMatchPair(BaseModel):
    """One contiguous match band between two videos.

    A "band" collapses adjacent same-pair matches into a frame range so the UI
    isn't drowned in per-frame matches when two clips share a long static
    moment. ``a_start_*``/``a_end_*`` reference video A; same for B.
    ``similarity`` is cosine similarity over DINOv2 frame embeddings,
    0.0–1.0, higher = stronger.
    """

    a_start_frame: int
    a_start_seconds: float
    a_end_frame: int
    a_end_seconds: float
    b_start_frame: int
    b_start_seconds: float
    b_end_frame: int
    b_end_seconds: float
    similarity: float = Field(..., ge=0.0, le=1.0)


class SceneMatchGroup(BaseModel):
    """All bands between a single ordered pair of videos (a, b)."""

    video_a_id: str
    video_b_id: str
    pairs: list[SceneMatchPair]


class IncidentSceneMatches(BaseModel):
    incident_id: str
    threshold: float
    total_pairs: int
    groups: list[SceneMatchGroup]
