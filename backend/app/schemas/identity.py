"""Schemas for the identity / re-ID workflow.

Identities are user-curated groupings of detection rows. The auto-
clusterer surfaces *suggestions* (the user's word for "maybe this is
the same person across cameras"); identities are what survives the
user's curation. We keep these distinct in the API so the UI can stop
presenting auto-clusters as ground truth — they're hints, not facts.
"""
from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


# ---------------------------------------------------------------------------
# Identity CRUD
# ---------------------------------------------------------------------------


class IdentityRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    incident_id: str
    label: str
    kind: str
    notes: str
    color: str
    locked: bool
    created_at: datetime
    updated_at: datetime
    # Member count + representative detection are appended by the API for
    # convenience (saves a round-trip per row); from-attributes ignores
    # extras gracefully.
    member_count: int = 0
    representative_detection_id: int | None = None


class IdentityCreate(BaseModel):
    label: str = Field(..., min_length=1, max_length=120)
    kind: str = Field("person", max_length=32)
    notes: str = ""
    color: str = "#5b8def"


class IdentityUpdate(BaseModel):
    label: str | None = Field(None, min_length=1, max_length=120)
    kind: str | None = None
    notes: str | None = None
    color: str | None = None
    locked: bool | None = None


# ---------------------------------------------------------------------------
# Membership
# ---------------------------------------------------------------------------


class AssignMembersRequest(BaseModel):
    """Add multiple detections to an identity in one call.

    Drag-from-cluster-card semantics: the user drags a 9-thumb cluster
    onto an identity row; the UI POSTs all 9 detection ids. Server
    silently skips detections already in this identity (re-runs of the
    same drag are idempotent) and reassigns detections that are in a
    *different* identity (with manual source) — the user's last word
    wins. Returns the count actually changed.
    """

    detection_ids: list[int] = Field(..., min_length=1)
    source: str = Field("manual", pattern="^(manual|auto)$")
    confidence: float = Field(1.0, ge=0.0, le=1.0)


class AssignMembersResponse(BaseModel):
    added: int
    moved: int  # reassigned from another identity
    skipped: int  # already in this identity


class IdentityMemberRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    identity_id: str
    detection_id: int
    source: str
    confidence: float
    created_at: datetime


class IdentityWithMembers(BaseModel):
    """Full identity payload for the right-rail inspector."""

    identity: IdentityRead
    members: list[IdentityMemberRead]
    exclusions: list[int]  # detection_ids the user has rejected


# ---------------------------------------------------------------------------
# Exclusions ("not this person")
# ---------------------------------------------------------------------------


class AddExclusionRequest(BaseModel):
    detection_ids: list[int] = Field(..., min_length=1)


class AddExclusionResponse(BaseModel):
    added: int
    skipped: int


# ---------------------------------------------------------------------------
# Auto-clusters (suggestions)
# ---------------------------------------------------------------------------


class ClusterMember(BaseModel):
    detection_id: int
    video_id: str
    frame_number: int
    seconds: float
    class_name: str
    confidence: float
    bbox_x: float
    bbox_y: float
    bbox_w: float
    bbox_h: float
    similarity_to_centroid: float


class AutoCluster(BaseModel):
    representative_detection_id: int
    class_name: str
    members: list[ClusterMember]
    # ``hard_case`` is True when the top-K similarity scores cluster
    # tightly (within 5% of the top score) — signal the model can't
    # tell these apart and the user should look carefully.
    hard_case: bool


class AutoClusters(BaseModel):
    incident_id: str
    threshold: float = Field(..., ge=-1.0, le=1.0)
    encoder: str
    total_detections: int
    clusters: list[AutoCluster]
    # Detections that didn't cluster with anyone above threshold —
    # surfaced separately so the UI can show "loners" without polluting
    # the main cluster list.
    singletons: list[ClusterMember]


# ---------------------------------------------------------------------------
# Detection-related read endpoints
# ---------------------------------------------------------------------------


class DetectionAtFrame(BaseModel):
    """One detection on the player frame overlay."""

    detection_id: int
    frame_number: int
    seconds: float
    class_name: str
    confidence: float
    bbox_x: float
    bbox_y: float
    bbox_w: float
    bbox_h: float
    identity_id: str | None = None
    identity_label: str | None = None
    identity_color: str | None = None


class DetectionsAtFrame(BaseModel):
    video_id: str
    frame_number: int
    detections: list[DetectionAtFrame]


class DetectionSummaryEntry(BaseModel):
    class_name: str
    count: int
    video_count: int


class DetectionSummary(BaseModel):
    incident_id: str
    encoder: str | None
    total_detections: int
    by_class: list[DetectionSummaryEntry]
