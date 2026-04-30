"""Schemas for the internal host-vision worker API.

The host worker computes embeddings + detections in its own process and
ships the result via these payloads. Embeddings are base64-encoded
float32 little-endian to keep the JSON wire format simple — same bytes
that go straight into ``video_frame_embeddings.embedding`` /
``video_detections.embedding``.
"""
from __future__ import annotations

from pydantic import BaseModel, Field


class VisionClaimRequest(BaseModel):
    worker_id: str


class VisionClaimResponse(BaseModel):
    job_id: int
    video_id: str
    incident_id: str
    original_filename: str
    proxy_path_in_container: str
    fps: float
    duration_seconds: float


class VisionProgressRequest(BaseModel):
    progress: int = Field(..., ge=0, le=100)
    stage: str | None = None
    progress_detail: str | None = None


class VisionDetection(BaseModel):
    class_name: str
    confidence: float = Field(..., ge=0.0, le=1.0)
    bbox_x: float = Field(..., ge=0.0, le=1.0)
    bbox_y: float = Field(..., ge=0.0, le=1.0)
    bbox_w: float = Field(..., ge=0.0, le=1.0)
    bbox_h: float = Field(..., ge=0.0, le=1.0)
    embedding_b64: str  # base64(float32 LE)


class VisionFrameSample(BaseModel):
    frame_number: int = Field(..., ge=0)
    seconds: float = Field(..., ge=0.0)
    encoder: str
    embedding_b64: str  # base64(float32 LE)
    detections: list[VisionDetection] = Field(default_factory=list)


class VisionCompleteRequest(BaseModel):
    """Replace-on-write: server deletes any existing rows for this video
    before inserting the supplied samples. Idempotent against re-runs."""

    encoder: str
    samples: list[VisionFrameSample]


class VisionFailedRequest(BaseModel):
    error: str | None = None


class VisionReconcileRequest(BaseModel):
    worker_id_prefix: str = "host/"


class VisionReconcileResponse(BaseModel):
    reset: int


class VisionHeartbeatRequest(BaseModel):
    worker_kind: str = "vision"
    host: str
    pid: int | None = None
    info: str | None = None
