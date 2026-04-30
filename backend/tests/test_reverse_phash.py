"""Tests for cross-incident perceptual-hash reverse search."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    Video,
    VideoPhash,
    new_id,
    phash_to_signed64,
)

from app.services.reverse_phash import (
    DEFAULT_REVERSE_THRESHOLD,
    MAX_TOP_K,
    search_phash_global,
)


def _signed(unsigned: int) -> int:
    return phash_to_signed64(unsigned)


async def _seed(
    sm: async_sessionmaker[AsyncSession],
    *,
    incidents: list[tuple[str, list[tuple[str, list[tuple[int, float, int]]]]]],
) -> dict[str, str]:
    """Seed (incident_name, [(video_filename, [(frame, secs, signed_phash)...])...])
    structures and return a name→id map for assertions.

    The map keys both incidents (by name) and videos (by ``incident_name/filename``).
    """
    name_to_id: dict[str, str] = {}
    async with sm() as s:
        for incident_name, videos in incidents:
            inc = Incident(
                id=new_id(),
                name=incident_name,
                created_at=datetime.now(timezone.utc),
            )
            s.add(inc)
            name_to_id[incident_name] = inc.id
            for video_filename, samples in videos:
                v = Video(
                    id=new_id(),
                    incident_id=inc.id,
                    original_path=f"/data/incidents/{inc.id}/originals/{video_filename}",
                    original_filename=video_filename,
                    fps=30.0,
                    frame_count=9000,
                    duration_seconds=300.0,
                    width=1920,
                    height=1080,
                    codec="h264",
                    created_at=datetime.now(timezone.utc),
                )
                s.add(v)
                name_to_id[f"{incident_name}/{video_filename}"] = v.id
                for frame, secs, ph in samples:
                    s.add(
                        VideoPhash(
                            video_id=v.id,
                            frame_number=frame,
                            seconds=secs,
                            phash=ph,
                        )
                    )
        await s.commit()
    return name_to_id


@pytest.mark.asyncio
async def test_returns_empty_on_clean_library(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker_() as s:
        out = await search_phash_global(s, query_signed=_signed(0xABCD))
    assert out.hits == []
    assert out.total_hashes_scanned == 0
    assert out.elapsed_ms >= 0


@pytest.mark.asyncio
async def test_finds_exact_match_across_incidents(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    target = 0xDEADBEEFCAFEBABE
    ids = await _seed(
        sessionmaker_,
        incidents=[
            (
                "case-A",
                [("anchor.mp4", [(100, 3.33, _signed(target))])],
            ),
            (
                "case-B",
                [
                    ("decoy.mp4", [(0, 0.0, _signed(0x1111111111111111))]),
                    ("match.mp4", [(900, 30.0, _signed(target))]),
                ],
            ),
        ],
    )
    async with sessionmaker_() as s:
        out = await search_phash_global(s, query_signed=_signed(target), threshold=0)
    # Both anchor.mp4 and match.mp4 share the target hash; both should rank
    # at distance 0 ahead of the decoy.
    distances = [h.distance for h in out.hits]
    assert distances[:2] == [0, 0]
    matched_video_ids = {h.video_id for h in out.hits if h.distance == 0}
    assert matched_video_ids == {ids["case-A/anchor.mp4"], ids["case-B/match.mp4"]}
    # Incident name comes through.
    incident_names = {h.incident_name for h in out.hits if h.distance == 0}
    assert incident_names == {"case-A", "case-B"}


@pytest.mark.asyncio
async def test_threshold_filters_far_hashes(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    base = 0xAAAAAAAAAAAAAAAA
    far = base ^ 0xFFFFFFFFFFFFFFFF  # 64-bit distance
    await _seed(
        sessionmaker_,
        incidents=[
            (
                "case",
                [
                    ("near.mp4", [(0, 0.0, _signed(base))]),
                    ("far.mp4", [(0, 0.0, _signed(far))]),
                ],
            ),
        ],
    )
    async with sessionmaker_() as s:
        loose = await search_phash_global(s, query_signed=_signed(base), threshold=64)
        tight = await search_phash_global(s, query_signed=_signed(base), threshold=10)
    # Loose: both visible; tight: only the exact match.
    assert len(loose.hits) == 2
    assert len(tight.hits) == 1
    assert tight.hits[0].original_filename == "near.mp4"


@pytest.mark.asyncio
async def test_exclude_video_id_drops_self(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    target = 0xC0FFEEC0FFEEC0FF
    ids = await _seed(
        sessionmaker_,
        incidents=[
            (
                "case",
                [
                    ("source.mp4", [(0, 0.0, _signed(target))]),
                    ("other.mp4", [(0, 0.0, _signed(target))]),
                ],
            ),
        ],
    )
    source_id = ids["case/source.mp4"]
    other_id = ids["case/other.mp4"]
    async with sessionmaker_() as s:
        with_self = await search_phash_global(s, query_signed=_signed(target))
        without = await search_phash_global(
            s, query_signed=_signed(target), exclude_video_id=source_id
        )
    assert {h.video_id for h in with_self.hits} == {source_id, other_id}
    assert {h.video_id for h in without.hits} == {other_id}


@pytest.mark.asyncio
async def test_top_k_limits_returned_hits(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    target = 0xDEADBEEF
    samples = [(i, float(i), _signed(target)) for i in range(20)]
    await _seed(
        sessionmaker_,
        incidents=[("case", [("clip.mp4", samples)])],
    )
    async with sessionmaker_() as s:
        out = await search_phash_global(s, query_signed=_signed(target), top_k=5)
    assert len(out.hits) == 5
    # All distances are 0; ordering is stable (by ranked dist), so the
    # top_k cap takes 5 of the 20 — which 5 isn't part of the contract.
    assert all(h.distance == 0 for h in out.hits)


@pytest.mark.asyncio
async def test_threshold_clamped_to_valid_range(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    """``threshold`` is clamped server-side regardless of caller input."""
    await _seed(
        sessionmaker_,
        incidents=[("case", [("a.mp4", [(0, 0.0, _signed(0))])])],
    )
    async with sessionmaker_() as s:
        below = await search_phash_global(s, query_signed=_signed(0), threshold=-99)
        above = await search_phash_global(s, query_signed=_signed(0), threshold=999)
    assert below.threshold == 0
    assert above.threshold == 64


@pytest.mark.asyncio
async def test_top_k_clamped_to_max(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    await _seed(
        sessionmaker_,
        incidents=[("case", [("a.mp4", [(0, 0.0, _signed(0))])])],
    )
    async with sessionmaker_() as s:
        # top_k larger than MAX is silently clamped — the API enforces the
        # ceiling separately via Query(le=MAX_TOP_K), but the service should
        # be defensive when called directly.
        out = await search_phash_global(s, query_signed=_signed(0), top_k=MAX_TOP_K * 10)
    # Only one row exists, so we get back only one regardless.
    assert len(out.hits) == 1
