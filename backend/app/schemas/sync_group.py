from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class SyncMemberCreate(BaseModel):
    video_id: str
    offset_frames: int = 0


class SyncMemberUpdate(BaseModel):
    offset_frames: int | None = None


class SyncMemberRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    sync_group_id: str
    video_id: str
    offset_frames: int


class SyncGroupCreate(BaseModel):
    name: str = Field("", max_length=255)
    members: list[SyncMemberCreate] = Field(default_factory=list)


class SyncGroupUpdate(BaseModel):
    name: str | None = None


class SyncGroupRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    incident_id: str
    name: str
    created_at: datetime
    members: list[SyncMemberRead]
