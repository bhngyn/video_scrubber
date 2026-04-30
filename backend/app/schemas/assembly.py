from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class AssemblySegmentBase(BaseModel):
    video_id: str
    source_in_frame: int = Field(ge=0)
    source_out_frame: int = Field(ge=1)
    track_index: int = Field(0, ge=0)
    sequence_start_frame: int = Field(0, ge=0)
    label: str = Field("", max_length=255)


class AssemblySegmentCreate(AssemblySegmentBase):
    pass


class AssemblySegmentFromMarker(BaseModel):
    marker_id: str
    track_index: int = Field(0, ge=0)
    sequence_start_frame: int = Field(0, ge=0)
    label: str | None = None


class AssemblySegmentUpdate(BaseModel):
    source_in_frame: int | None = Field(None, ge=0)
    source_out_frame: int | None = Field(None, ge=1)
    track_index: int | None = Field(None, ge=0)
    sequence_start_frame: int | None = Field(None, ge=0)
    label: str | None = None


class AssemblySegmentRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    assembly_id: str
    video_id: str
    source_in_frame: int
    source_out_frame: int
    track_index: int
    sequence_start_frame: int
    label: str
    created_at: datetime


class AssemblyCreate(BaseModel):
    name: str = Field("", max_length=255)
    frame_rate: float | None = None
    ntsc: bool = False


class AssemblyUpdate(BaseModel):
    name: str | None = None
    frame_rate: float | None = None
    ntsc: bool | None = None


class AssemblyRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    incident_id: str
    name: str
    frame_rate: float
    ntsc: bool
    created_at: datetime
    segments: list[AssemblySegmentRead]
