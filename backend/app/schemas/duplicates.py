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


class DuplicateOfInfo(BaseModel):
    """Resolved metadata for a video that another video flags as a duplicate.

    Returned by ``GET /api/videos/{id}/duplicate-of`` so the UI can render
    a chip like "Duplicate of <filename> in <incident>" without making the
    main ``VideoRead`` shape any wider.
    """

    video_id: str
    incident_id: str
    incident_name: str
    original_filename: str
