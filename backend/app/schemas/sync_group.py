from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


# Defensive bound on per-member sync offsets. INT32 fits ~828 days at 30fps,
# which dwarfs any realistic incident, while blocking pathological inputs
# (Python int has no native cap, but downstream consumers — Premiere XML
# integer fields, JS Number for the timeline math — don't tolerate
# arbitrarily large values). Symmetric so negative offsets (lane starts
# earlier than the group's t=0) stay valid.
_OFFSET_FRAMES_LIMIT = 2_147_483_647


class SyncMemberCreate(BaseModel):
    video_id: str
    offset_frames: int = Field(0, ge=-_OFFSET_FRAMES_LIMIT, le=_OFFSET_FRAMES_LIMIT)


class SyncMemberUpdate(BaseModel):
    offset_frames: int | None = Field(
        None, ge=-_OFFSET_FRAMES_LIMIT, le=_OFFSET_FRAMES_LIMIT
    )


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
