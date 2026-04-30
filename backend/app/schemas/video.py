from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class VideoRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    incident_id: str
    original_filename: str
    original_path: str
    original_hash: str | None
    duplicate_of_video_id: str | None = None
    fps: float | None
    r_frame_rate: str | None
    avg_frame_rate: str | None
    duration_seconds: float | None
    frame_count: int | None
    width: int | None
    height: int | None
    codec: str | None
    audio_codec: str | None
    created_at: datetime


class VideoFromPathRequest(BaseModel):
    """Dev-only: register a video already present under /test-videos."""

    relative_path: str = Field(
        ...,
        description="Path RELATIVE to TEST_VIDEOS_ROOT, e.g. 'subdir/clip.mp4'.",
    )
