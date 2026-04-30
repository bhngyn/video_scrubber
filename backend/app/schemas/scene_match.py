from __future__ import annotations

from pydantic import BaseModel, Field


class SceneMatchPair(BaseModel):
    """One contiguous match band between two videos.

    A "band" collapses adjacent same-pair hashes into a frame range so the UI
    isn't drowned in per-frame matches when two clips share a long static
    moment. ``a_start_*``/``a_end_*`` reference video A; same for B.
    """

    a_start_frame: int
    a_start_seconds: float
    a_end_frame: int
    a_end_seconds: float
    b_start_frame: int
    b_start_seconds: float
    b_end_frame: int
    b_end_seconds: float
    distance: int = Field(..., ge=0, le=64)


class SceneMatchGroup(BaseModel):
    """All bands between a single ordered pair of videos (a, b)."""

    video_a_id: str
    video_b_id: str
    pairs: list[SceneMatchPair]


class IncidentSceneMatches(BaseModel):
    incident_id: str
    threshold: int
    total_pairs: int
    groups: list[SceneMatchGroup]
