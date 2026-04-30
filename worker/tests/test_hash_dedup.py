"""Hash ingest job sets ``duplicate_of_video_id`` when an earlier video
shares the same SHA-256.

This test exercises the dedup logic in isolation by stubbing the actual
SHA-256 computation. We don't need to read real bytes from disk — the unit
under test is "given a digest, find any earlier video with that digest and
record a pointer to the earliest one."
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    Video,
    new_id,
)

from app.jobs import hash_job
from app.jobs.base import JobContext


class _StubProgress:
    """Minimal JobContext stand-in that captures the bits hash_job touches.

    The real JobContext is built by the runner from a ProcessingJob row;
    here we only need ``video``, ``session``, ``log``, and ``set_progress``
    to be wired up. Everything else (cancel events, log paths, etc.) is
    irrelevant to the dedup branch.
    """

    def __init__(self, *, session: AsyncSession, video: Video) -> None:
        self.session = session
        self.video = video
        self.logs: list[str] = []

    def log(self, msg: str) -> None:
        self.logs.append(msg)

    async def set_progress(self, pct: int) -> None:
        self._pct = pct


@pytest.mark.asyncio
async def test_hash_dedup_points_at_earliest_match(
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Three videos all hash to the same digest; the third should point at
    the first, not the second."""
    digest = "f" * 64  # arbitrary 256-bit hex string
    fake_path = tmp_path / "fake.mp4"
    fake_path.write_bytes(b"\x00")  # any non-empty file so .exists() passes

    monkeypatch.setattr(hash_job, "_sha256_file", lambda p: (digest, 1))

    inc1 = new_id()
    inc2 = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)

    async with sessionmaker_() as session:
        session.add_all(
            [
                Incident(id=inc1, name="A", case_number="", investigator="", notes="", created_at=base),
                Incident(id=inc2, name="B", case_number="", investigator="", notes="", created_at=base),
            ]
        )
        v1 = Video(
            id=new_id(),
            incident_id=inc1,
            original_path=str(fake_path),
            original_filename="first.mp4",
            original_hash=digest,
            created_at=base,
        )
        v2 = Video(
            id=new_id(),
            incident_id=inc1,
            original_path=str(fake_path),
            original_filename="second.mp4",
            original_hash=digest,
            created_at=base + timedelta(minutes=1),
        )
        session.add_all([v1, v2])
        await session.commit()
        v1_id = v1.id
        v2_id = v2.id

    # Now register v3 in a different incident and run the hash job — it
    # should resolve to v1, not v2.
    async with sessionmaker_() as session:
        v3 = Video(
            id=new_id(),
            incident_id=inc2,
            original_path=str(fake_path),
            original_filename="third.mp4",
            created_at=base + timedelta(minutes=2),
        )
        session.add(v3)
        await session.flush()
        v3_id = v3.id

        ctx = _StubProgress(session=session, video=v3)
        await hash_job.run(ctx)  # type: ignore[arg-type]
        await session.commit()

    async with sessionmaker_() as session:
        result = await session.get(Video, v3_id)
        assert result is not None
        assert result.original_hash == digest
        assert result.duplicate_of_video_id == v1_id
        assert result.duplicate_of_video_id != v2_id


@pytest.mark.asyncio
async def test_hash_dedup_skips_when_no_earlier_match(
    sessionmaker_: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A unique-hash video stays unflagged."""
    digest = "a" * 64
    fake_path = tmp_path / "fake.mp4"
    fake_path.write_bytes(b"\x00")

    monkeypatch.setattr(hash_job, "_sha256_file", lambda p: (digest, 1))

    inc = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)

    async with sessionmaker_() as session:
        session.add(
            Incident(
                id=inc,
                name="A",
                case_number="",
                investigator="",
                notes="",
                created_at=base,
            )
        )
        v = Video(
            id=new_id(),
            incident_id=inc,
            original_path=str(fake_path),
            original_filename="lonely.mp4",
            created_at=base,
        )
        session.add(v)
        await session.flush()
        v_id = v.id

        await hash_job.run(_StubProgress(session=session, video=v))  # type: ignore[arg-type]
        await session.commit()

    async with sessionmaker_() as session:
        result = await session.get(Video, v_id)
        assert result is not None
        assert result.original_hash == digest
        assert result.duplicate_of_video_id is None
