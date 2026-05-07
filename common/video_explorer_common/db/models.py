"""SQLAlchemy 2.x models per CLAUDE.md.

The data model is fixed by spec — do not invent fields without proposing in chat.
"""
from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import (
    Boolean,
    DateTime,
    Enum as SAEnum,
    Float,
    ForeignKey,
    Integer,
    LargeBinary,
    String,
    Text,
)
from sqlalchemy.orm import (
    DeclarativeBase,
    Mapped,
    mapped_column,
    relationship,
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def new_id() -> str:
    return str(uuid.uuid4())


# ---------------------------------------------------------------------------
# Perceptual-hash bit-pattern helpers
# ---------------------------------------------------------------------------
#
# ``imagehash.phash`` returns a 64-bit unsigned int. SQLite's INTEGER column
# is signed 8-byte, so we round-trip via two's complement to preserve the
# bit pattern across the wire. Centralised so the worker (write side) and
# the backend matcher (read side) can't drift.


def phash_to_signed64(unsigned: int) -> int:
    """Map a 64-bit unsigned hash to the signed range stored on disk."""
    return unsigned if unsigned < (1 << 63) else unsigned - (1 << 64)


def phash_to_unsigned64(signed: int) -> int:
    """Recover the unsigned 64-bit hash from the on-disk signed value."""
    return signed if signed >= 0 else signed + (1 << 64)


class Base(DeclarativeBase):
    pass


# ---------------------------------------------------------------------------
# Enums
# ---------------------------------------------------------------------------


class JobKind(str, enum.Enum):
    hash = "hash"
    probe = "probe"
    proxy = "proxy"
    waveform_10ms = "waveform_10ms"
    waveform_100ms = "waveform_100ms"
    waveform_1s = "waveform_1s"
    thumbs_1s = "thumbs_1s"
    thumbs_5f = "thumbs_5f"
    motion = "motion"
    phash = "phash"
    # Object detection + per-frame & per-box visual embedding. Runs on the
    # host vision worker (Apple Silicon MPS) by default; in-container fallback
    # is opt-in via VISION_MAX_CONCURRENCY.
    vision = "vision"


JOB_KINDS_IN_ORDER: tuple[JobKind, ...] = (
    JobKind.hash,
    JobKind.probe,
    JobKind.proxy,
    JobKind.waveform_1s,
    JobKind.thumbs_1s,
    JobKind.waveform_100ms,
    JobKind.waveform_10ms,
    JobKind.thumbs_5f,
    JobKind.motion,
    JobKind.phash,
    JobKind.vision,
)


class JobStatus(str, enum.Enum):
    pending = "pending"
    processing = "processing"
    ready = "ready"
    failed = "failed"


class MarkerKind(str, enum.Enum):
    point = "point"
    segment = "segment"


# ---------------------------------------------------------------------------
# Tables
# ---------------------------------------------------------------------------


class Incident(Base):
    __tablename__ = "incidents"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    case_number: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    investigator: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    videos: Mapped[list["Video"]] = relationship(
        back_populates="incident", cascade="all, delete-orphan"
    )
    sync_groups: Mapped[list["SyncGroup"]] = relationship(
        back_populates="incident", cascade="all, delete-orphan"
    )
    assemblies: Mapped[list["Assembly"]] = relationship(
        back_populates="incident", cascade="all, delete-orphan"
    )


class Video(Base):
    __tablename__ = "videos"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    incident_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    original_path: Mapped[str] = mapped_column(Text, nullable=False)
    original_filename: Mapped[str] = mapped_column(Text, nullable=False)
    original_hash: Mapped[Optional[str]] = mapped_column(
        String(64), nullable=True, index=True
    )
    # When this video's original_hash matches an earlier-registered video's,
    # this points at the earliest such video (regardless of incident). Set by
    # the hash ingest job after computing SHA-256. Investigators get a chip in
    # the UI; ingestion is not refused — the same content may legitimately be
    # re-encoded or re-collected and tracked separately.
    duplicate_of_video_id: Mapped[Optional[str]] = mapped_column(
        String(36),
        ForeignKey("videos.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )

    # Probed metadata. fps is the canonical CFR-forced rate (matches proxy).
    fps: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    r_frame_rate: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    avg_frame_rate: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    duration_seconds: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    frame_count: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    width: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    height: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    codec: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    audio_codec: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    incident: Mapped[Incident] = relationship(back_populates="videos")
    jobs: Mapped[list["ProcessingJob"]] = relationship(
        back_populates="video", cascade="all, delete-orphan"
    )
    markers: Mapped[list["Marker"]] = relationship(
        back_populates="video", cascade="all, delete-orphan"
    )
    phashes: Mapped[list["VideoPhash"]] = relationship(
        back_populates="video", cascade="all, delete-orphan"
    )

    def derived_dir_relative(self) -> str:
        """Path relative to data root: incidents/<incident_id>/derived/<video_id>/"""
        return f"incidents/{self.incident_id}/derived/{self.id}"

    def originals_dir_relative(self) -> str:
        return f"originals/{self.incident_id}"


class ProcessingJob(Base):
    __tablename__ = "processing_jobs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False, index=True
    )
    kind: Mapped[JobKind] = mapped_column(SAEnum(JobKind, native_enum=False), nullable=False)
    status: Mapped[JobStatus] = mapped_column(
        SAEnum(JobStatus, native_enum=False), nullable=False, default=JobStatus.pending, index=True
    )
    progress: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # Short, human-readable stage label updated by the job handler (e.g.
    # "decoding", "embedding", "writing"). Surfaced to the UI alongside the
    # progress bar so a long-running job doesn't look frozen at "47%".
    stage: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    # Fine-grained detail accompanying the stage label (e.g. "312/600 frames").
    # Optional — many jobs only need ``stage``. Kept separate so the UI can
    # style stage as a label and detail as a tabular-numerals counter.
    progress_detail: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    worker_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    claimed_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    video: Mapped[Video] = relationship(back_populates="jobs")


class Marker(Base):
    __tablename__ = "markers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False, index=True
    )
    kind: Mapped[MarkerKind] = mapped_column(SAEnum(MarkerKind, native_enum=False), nullable=False)

    start_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    start_seconds: Mapped[float] = mapped_column(Float, nullable=False)
    end_frame: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    end_seconds: Mapped[Optional[float]] = mapped_column(Float, nullable=True)

    label: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    category: Mapped[str] = mapped_column(
        String(64),
        ForeignKey(
            "marker_categories.slug", ondelete="RESTRICT", onupdate="CASCADE"
        ),
        default="amber",
        nullable=False,
    )
    color: Mapped[str] = mapped_column(String(16), default="#ffb224", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    created_by: Mapped[str] = mapped_column(String(255), default="", nullable=False)

    video: Mapped[Video] = relationship(back_populates="markers")


class VideoPhash(Base):
    """Perceptual hash sample for cross-video scene-match suggestions.

    One row per sampled frame (scene-change boundary, with a floor every
    PHASH_FLOOR_INTERVAL_S of static footage). The hash is imagehash.phash —
    a 64-bit DCT hash. Stored as signed INTEGER; query-time matching reads
    the column into a uint64 NumPy array and brute-forces Hamming distance.
    """

    __tablename__ = "video_phashes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False, index=True
    )
    frame_number: Mapped[int] = mapped_column(Integer, nullable=False)
    seconds: Mapped[float] = mapped_column(Float, nullable=False)
    phash: Mapped[int] = mapped_column(Integer, nullable=False)

    video: Mapped[Video] = relationship(back_populates="phashes")


class VideoFrameEmbedding(Base):
    """One full-frame embedding per sampled frame, written by the vision job.

    The embedding is the encoder's output (DINOv2 ViT-S/14 → 384 floats by
    default; ViT-B/14 → 768 floats). Stored as a LargeBinary blob of
    little-endian float32 so the same bytes are portable across processes
    and architectures (host MPS worker writes, container backend reads).

    Sample positions reuse the phash sampler's selection (motion-driven +
    floor-every-10s, capped at 600 per video) so the two indices line up
    frame-for-frame and a hit in one is meaningful next to the other.
    """

    __tablename__ = "video_frame_embeddings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False, index=True
    )
    frame_number: Mapped[int] = mapped_column(Integer, nullable=False)
    seconds: Mapped[float] = mapped_column(Float, nullable=False)
    # Encoder model identifier (e.g. "dinov2_vits14") — embeddings are NOT
    # comparable across encoders, so any cross-encoder query must filter by
    # this column. Indexed to keep the per-encoder fan-out cheap.
    encoder: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    embedding: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)


class VideoDetection(Base):
    """One detected object per sampled frame, with its own embedding.

    The detector (YOLOv8n by default) emits 0..N bounding boxes per frame;
    we keep boxes above a configurable confidence (default 0.4) and embed
    each crop separately. The crop embedding lives next to the full-frame
    embedding so re-identification queries can compare to either or both.

    Bbox is stored normalized 0..1 to source dimensions so it survives
    proxy resizing.
    """

    __tablename__ = "video_detections"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False, index=True
    )
    frame_number: Mapped[int] = mapped_column(Integer, nullable=False)
    seconds: Mapped[float] = mapped_column(Float, nullable=False)
    class_name: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    # Normalized bbox: 0..1 in image coordinates. (x, y) is the top-left,
    # (w, h) is the size — bottom-right is (x+w, y+h).
    bbox_x: Mapped[float] = mapped_column(Float, nullable=False)
    bbox_y: Mapped[float] = mapped_column(Float, nullable=False)
    bbox_w: Mapped[float] = mapped_column(Float, nullable=False)
    bbox_h: Mapped[float] = mapped_column(Float, nullable=False)
    encoder: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    embedding: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)


class Identity(Base):
    """User-curated identity (a person, a vehicle, an object) within an incident.

    The fuzzy-detection problem (police uniforms = visually similar but
    distinct people) means we never trust auto-clustering as ground
    truth. The user adopts suggestions into named identities and curates
    them; this is the persistence layer for that workflow.
    """

    __tablename__ = "identities"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    incident_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    label: Mapped[str] = mapped_column(String(120), nullable=False)
    # Loose YOLO-class hint: "person", "vehicle", "object", "other".
    # Pre-fills the cluster threshold defaults (people need looser
    # matching than vehicles since pose varies more).
    kind: Mapped[str] = mapped_column(String(32), nullable=False, default="person")
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    color: Mapped[str] = mapped_column(String(16), nullable=False, default="#5b8def")
    # Locking freezes the membership: subsequent auto-cluster runs and
    # exclusions may not modify the identity. The user toggles this once
    # they've curated.
    locked: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class IdentityMember(Base):
    """A detection assigned to an identity. Many-to-one detection -> identity
    (a detection belongs to at most one identity at a time)."""

    __tablename__ = "identity_members"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    identity_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("identities.id", ondelete="CASCADE"), nullable=False, index=True
    )
    detection_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("video_detections.id", ondelete="CASCADE"),
        nullable=False, unique=True, index=True,
    )
    # Where the assignment came from. ``auto`` means a future automated
    # pass made it; ``manual`` means the user clicked. Surfaced in the UI
    # so manual assignments are visually distinct from machine ones.
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="manual")
    confidence: Mapped[float] = mapped_column(Float, default=1.0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class IdentityExclusion(Base):
    """Negative training data: "this detection is **not** that identity".

    When the user rejects a suggested match, we record it so the auto-
    clusterer stops re-suggesting the same pair. Surfaces in the
    inspector as a collapsed "rejected" list.
    """

    __tablename__ = "identity_exclusions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    identity_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("identities.id", ondelete="CASCADE"), nullable=False, index=True
    )
    detection_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("video_detections.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class WorkerHeartbeat(Base):
    """Per-worker heartbeat row, updated every ~30s by long-running workers.

    The Settings page reads the row keyed by ``worker_kind="vision"`` to
    show the user whether the host vision worker is currently active and
    on which device. ``last_seen_at`` lets the UI distinguish "running" from
    "started but went away" — older than ~60s = inactive.

    Use ``UPSERT`` semantics from the writer: one row per (worker_kind, host).
    """

    __tablename__ = "worker_heartbeats"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    worker_kind: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    host: Mapped[str] = mapped_column(String(128), nullable=False)
    pid: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False, index=True
    )
    # Free-form JSON-as-text so we can stash model name, device, version
    # without bumping the schema each time.
    info: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


class MarkerCategory(Base):
    __tablename__ = "marker_categories"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    slug: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    label: Mapped[str] = mapped_column(String(64), nullable=False)
    color: Mapped[str] = mapped_column(String(16), nullable=False)
    icon: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class SyncGroup(Base):
    __tablename__ = "sync_groups"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    incident_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    incident: Mapped[Incident] = relationship(back_populates="sync_groups")
    members: Mapped[list["SyncMember"]] = relationship(
        back_populates="sync_group", cascade="all, delete-orphan"
    )


class SyncMember(Base):
    __tablename__ = "sync_members"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    sync_group_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("sync_groups.id", ondelete="CASCADE"), nullable=False, index=True
    )
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), nullable=False, index=True
    )
    offset_frames: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    sync_group: Mapped[SyncGroup] = relationship(back_populates="members")


class Assembly(Base):
    __tablename__ = "assemblies"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    incident_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    frame_rate: Mapped[float] = mapped_column(Float, default=24.0, nullable=False)
    ntsc: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    incident: Mapped[Incident] = relationship(back_populates="assemblies")
    segments: Mapped[list["AssemblySegment"]] = relationship(
        back_populates="assembly", cascade="all, delete-orphan"
    )


class AssemblySegment(Base):
    __tablename__ = "assembly_segments"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    assembly_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("assemblies.id", ondelete="CASCADE"), nullable=False, index=True
    )
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="RESTRICT"), nullable=False, index=True
    )
    source_in_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    source_out_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    track_index: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    sequence_start_frame: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    label: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    assembly: Mapped[Assembly] = relationship(back_populates="segments")
