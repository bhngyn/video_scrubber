from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


MarkerKind = Literal["point", "segment"]


class MarkerCreate(BaseModel):
    kind: MarkerKind
    start_frame: int = Field(..., ge=0)
    start_seconds: float = Field(..., ge=0)
    end_frame: int | None = Field(None, ge=0)
    end_seconds: float | None = Field(None, ge=0)
    label: str = Field("", max_length=255)
    description: str = ""
    category: str = Field("amber", max_length=64)
    color: str = Field("#ffb224", max_length=16)
    created_by: str = Field("", max_length=255)


class MarkerUpdate(BaseModel):
    start_frame: int | None = Field(None, ge=0)
    start_seconds: float | None = Field(None, ge=0)
    end_frame: int | None = Field(None, ge=0)
    end_seconds: float | None = Field(None, ge=0)
    label: str | None = None
    description: str | None = None
    category: str | None = None
    color: str | None = None


class MarkerRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    video_id: str
    kind: MarkerKind
    start_frame: int
    start_seconds: float
    end_frame: int | None
    end_seconds: float | None
    label: str
    description: str
    category: str
    color: str
    created_at: datetime
    created_by: str
