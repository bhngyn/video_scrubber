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
        return f"incidents/{self.incident_id}/originals"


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
    category: Mapped[str] = mapped_column(String(64), default="amber", nullable=False)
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
