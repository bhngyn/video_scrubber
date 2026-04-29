from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class IncidentCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    case_number: str = Field("", max_length=255)
    investigator: str = Field("", max_length=255)
    notes: str = Field("")


class IncidentUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=255)
    case_number: str | None = Field(None, max_length=255)
    investigator: str | None = Field(None, max_length=255)
    notes: str | None = None


class IncidentRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    case_number: str
    investigator: str
    notes: str
    created_at: datetime


class IncidentSummary(IncidentRead):
    """List-view payload — same fields plus video_count."""

    video_count: int = 0
