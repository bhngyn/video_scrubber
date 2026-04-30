from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


HEX_COLOR_PATTERN = r"^#[0-9a-fA-F]{6}$"
ICON_PATTERN = r"^[a-z0-9-]{1,32}$"


class MarkerCategoryCreate(BaseModel):
    label: str = Field(..., min_length=1, max_length=64)
    color: str = Field(..., pattern=HEX_COLOR_PATTERN, max_length=16)
    icon: str | None = Field(None, pattern=ICON_PATTERN, max_length=32)
    sort_order: int | None = Field(None, ge=0)


class MarkerCategoryUpdate(BaseModel):
    label: str | None = Field(None, min_length=1, max_length=64)
    color: str | None = Field(None, pattern=HEX_COLOR_PATTERN, max_length=16)
    icon: str | None = Field(None, max_length=32)
    sort_order: int | None = Field(None, ge=0)


class MarkerCategoryRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    slug: str
    label: str
    color: str
    icon: str | None
    sort_order: int
    created_at: datetime
