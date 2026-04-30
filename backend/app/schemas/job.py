from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict


class JobRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    video_id: str
    kind: str
    status: str
    progress: int
    # Optional human-readable stage label set by the worker (e.g. "decoding",
    # "embedding"). Surfaced in the UI alongside the bar so a long-running
    # job doesn't look frozen at "47%".
    stage: str | None = None
    progress_detail: str | None = None
    error: str | None
    attempts: int
    worker_id: str | None
    claimed_at: datetime | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime
