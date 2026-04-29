"""Schemas for the internal host-proxy worker API.

This API is consumed only by ``scripts/proxy_worker_host.py`` running
natively on the macOS host. It exists because two SQLite writers across
the Docker Desktop VM boundary (container worker + host worker) corrupt
the database — see CLAUDE.md → "Hardware acceleration on macOS".
"""
from __future__ import annotations

from pydantic import BaseModel, Field


class ReconcileStaleRequest(BaseModel):
    # Must start with ``host/`` so the LIKE filter in the reconcile endpoint
    # cannot match container worker_ids (which are ``{hostname}/{pid}``).
    # Reject ``%`` and ``_`` so a caller can't smuggle LIKE wildcards in.
    worker_id_prefix: str = Field(
        ..., min_length=5, max_length=32, pattern=r"^host/[^%_]*$"
    )


class ReconcileStaleResponse(BaseModel):
    reset: int


class ClaimRequest(BaseModel):
    worker_id: str = Field(..., min_length=1, max_length=64)


class ClaimResponse(BaseModel):
    job_id: int
    video_id: str
    incident_id: str
    original_path: str
    duration_seconds: float


class ProgressRequest(BaseModel):
    progress: int = Field(..., ge=0, le=100)


class FailedRequest(BaseModel):
    error: str = Field(default="", max_length=4000)
