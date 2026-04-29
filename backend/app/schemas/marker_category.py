from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


HEX_COLOR_PATTERN = r"^#[0-9a-fA-F]{6}$"


class MarkerCategoryCreate(BaseModel):
    label: str = Field(..., min_length=1, max_length=64)
    color: str = Field(..., pattern=HEX_COLOR_PATTERN, max_length=16)
    sort_order: int | None = Field(None, ge=0)


class MarkerCategoryUpdate(BaseModel):
    label: str | None = Field(None, min_length=1, max_length=64)
    color: str | None = Field(None, pattern=HEX_COLOR_PATTERN, max_length=16)
    sort_order: int | None = Field(None, ge=0)


class MarkerCategoryRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    slug: str
    label: str
    color: str
    sort_order: int
    created_at: datetime
