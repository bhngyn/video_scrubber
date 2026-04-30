from __future__ import annotations

from pydantic import BaseModel

from app.schemas.video import VideoRead


class DuplicateGroup(BaseModel):
    """A set of videos in one incident that share an ``original_hash``."""

    original_hash: str
    videos: list[VideoRead]


class IncidentDuplicates(BaseModel):
    incident_id: str
    groups: list[DuplicateGroup]
