"""Tests for the cross-video scene-match suggestion service + endpoint."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    Video,
    VideoPhash,
    new_id,
    phash_to_signed64,
)

from app.services.scene_matches import (
    DEFAULT_HAMMING_THRESHOLD,
    _popcount64_for_tests,
    compute_incident_scene_matches,
)


def _to_signed64(unsigned: int) -> int:
    """Test alias for the on-disk signed-64 encoding."""
    return phash_to_signed64(unsigned)


# ---------------------------------------------------------------------------
# popcount
# ---------------------------------------------------------------------------


def test_popcount_zero_and_full():
    assert _popcount64_for_tests([0]) == [0]
    assert _popcount64_for_tests([(1 << 64) - 1]) == [64]


def test_popcount_known_values():
    # 0b1, 0b11, 0b111, ...
    inputs = [(1 << k) - 1 for k in range(0, 65)]
    expected = list(range(0, 65))
    assert _popcount64_for_tests(inputs) == expected


def test_popcount_xor_distance_symmetric():
    # Two hashes differing by exactly N bits → popcount(xor) == N.
    a = 0xDEADBEEFCAFEBABE
    b = a ^ 0x000000000000000F  # flip 4 bits
    assert _popcount64_for_tests([a ^ b])[0] == 4


# ---------------------------------------------------------------------------
# Match computation
# ---------------------------------------------------------------------------


async def _seed_incident(
    sm: async_sessionmaker[AsyncSession],
    *,
    n_videos: int = 2,
    hashes: list[str | None] | None = None,
) -> tuple[str, list[str]]:
    """Seed an incident with ``n_videos`` videos.

    ``hashes`` (when provided) sets each video's ``original_hash`` — pass two
    equal entries to simulate a re-upload of the same source file. Defaults
    to all-null (matches the pre-hash-job state)."""
    if hashes is not None and len(hashes) != n_videos:
        raise ValueError("hashes length must match n_videos")
    async with sm() as s:
        inc = Incident(id=new_id(), name="case", created_at=datetime.now(timezone.utc))
        s.add(inc)
        ids: list[str] = []
        for i in range(n_videos):
            v = Video(
                id=new_id(),
                incident_id=inc.id,
                original_path=f"/data/incidents/x/originals/v{i}.mp4",
                original_filename=f"v{i}.mp4",
                original_hash=(hashes[i] if hashes is not None else None),
                fps=30.0,
                frame_count=9000,
                duration_seconds=300.0,
                width=1920,
                height=1080,
                codec="h264",
                created_at=datetime.now(timezone.utc),
            )
            s.add(v)
            ids.append(v.id)
        await s.commit()
        return inc.id, ids


async def _seed_phashes(
    sm: async_sessionmaker[AsyncSession],
    rows: list[tuple[str, int, float, int]],
) -> None:
    async with sm() as s:
        for vid, frame, secs, ph in rows:
            s.add(VideoPhash(video_id=vid, frame_number=frame, seconds=secs, phash=ph))
        await s.commit()


@pytest.mark.asyncio
async def test_no_matches_when_only_one_video(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, vids = await _seed_incident(sessionmaker_, n_videos=1)
    await _seed_phashes(sessionmaker_, [(vids[0], 0, 0.0, _to_signed64(0xDEAD))])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc)
    assert out.total_pairs == 0
    assert out.groups == []


@pytest.mark.asyncio
async def test_identical_hashes_match(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    h = _to_signed64(0xDEADBEEFCAFEBABE)
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, h),
        (b, 0, 0.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    assert out.total_pairs == 1
    assert len(out.groups) == 1
    grp = out.groups[0]
    assert {grp.video_a_id, grp.video_b_id} == {a, b}
    assert grp.pairs[0].distance == 0


@pytest.mark.asyncio
async def test_threshold_filters_distant_pairs(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    base = 0xAAAAAAAAAAAAAAAA
    far = base ^ 0xFFFFFFFFFFFFFFFF  # 64-bit distance
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, _to_signed64(base)),
        (b, 0, 0.0, _to_signed64(far)),
    ])
    async with sessionmaker_() as s:
        loose = await compute_incident_scene_matches(s, inc, threshold=64)
        tight = await compute_incident_scene_matches(s, inc, threshold=10)
    assert loose.total_pairs == 1
    assert tight.total_pairs == 0


@pytest.mark.asyncio
async def test_adjacent_matches_collapse_into_band(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Per-second matches across two adjacent seconds should fold into a
    single band so the UI shows '0:00–0:02 ≈ 1:00–1:02', not three rows.

    The endpoint canonicalises group ordering as ``video_a_id < video_b_id``,
    so the test seeds two clusters (early-time on one fixture clip, later-time
    on the other) and verifies the band's range collapse without depending on
    which UUID happens to sort first.
    """
    inc, [v_early, v_late] = await _seed_incident(sessionmaker_, n_videos=2)
    h = _to_signed64(0x1234567812345678)
    await _seed_phashes(sessionmaker_, [
        (v_early, 0, 0.0, h),
        (v_early, 30, 1.0, h),
        (v_early, 60, 2.0, h),
        (v_late, 1800, 60.0, h),
        (v_late, 1830, 61.0, h),
        (v_late, 1860, 62.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    assert out.total_pairs == 1
    grp = out.groups[0]
    pair = grp.pairs[0]
    # Project (a/b in the response) back onto our (early/late) fixtures.
    early_is_a = grp.video_a_id == v_early
    early_start = pair.a_start_seconds if early_is_a else pair.b_start_seconds
    early_end = pair.a_end_seconds if early_is_a else pair.b_end_seconds
    late_start = pair.b_start_seconds if early_is_a else pair.a_start_seconds
    late_end = pair.b_end_seconds if early_is_a else pair.a_end_seconds
    assert early_start == 0.0
    assert early_end == 2.0
    assert late_start == 60.0
    assert late_end == 62.0


@pytest.mark.asyncio
async def test_bridge_pair_fuses_two_clusters(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A pair that's adjacent to two existing bands should fuse them.

    Greedy first-match-wins gets this wrong: it merges the bridge into one
    cluster and leaves the other as a separate band, so investigators see
    two suggestions for what's really one shared moment.

    Setup: clip A samples at 0s and 4s; clip B samples at 60s and 64s. With
    BAND_GAP_S=2s, (0,60) seeds band #1, (4,64) seeds band #2 (gap 4 > 2 on
    both axes), then (2,62) is within tolerance of *both* — it must fuse,
    leaving exactly one band 0–4s ↔ 60–64s.
    """
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    h = _to_signed64(0xCAFEBABEDEADBEEF)
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, h),
        (a, 60, 2.0, h),
        (a, 120, 4.0, h),
        (b, 1800, 60.0, h),
        (b, 1860, 62.0, h),
        (b, 1920, 64.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    assert out.total_pairs == 1, (
        "Bridge pair must fuse the two clusters; "
        f"got {out.total_pairs} bands"
    )


@pytest.mark.asyncio
async def test_non_adjacent_matches_stay_separate(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A 30s gap in sample seconds must NOT merge into one band."""
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    h = _to_signed64(0xBEEFBEEFBEEFBEEF)
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, h),
        (a, 900, 30.0, h),
        (b, 0, 0.0, h),
        (b, 900, 30.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    pairs = out.groups[0].pairs
    assert len(pairs) >= 2  # 0s↔0s, 30s↔30s; cross-pairs may add more
    # Each band has start==end (single sample) since no adjacency.
    assert any(p.a_start_seconds == 0.0 and p.b_start_seconds == 0.0 for p in pairs)
    assert any(p.a_start_seconds == 30.0 and p.b_start_seconds == 30.0 for p in pairs)


# ---------------------------------------------------------------------------
# Same-hash filter — re-uploads of the same source file shouldn't surface
# as cross-camera matches. They go through the duplicates endpoint instead.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_same_hash_videos_excluded(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Two videos with identical original_hash are skipped from scene-matches.

    Without the filter this would produce one perfect-match group (distance 0)
    that the user has no use for — they want to see cross-camera correlations,
    not their own re-uploads."""
    same = "a" * 64  # any non-null SHA-256-shaped string works
    inc, [a, b] = await _seed_incident(
        sessionmaker_, n_videos=2, hashes=[same, same]
    )
    h = _to_signed64(0xCAFEBABEDEADBEEF)
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, h),
        (b, 0, 0.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    assert out.total_pairs == 0
    assert out.groups == []


@pytest.mark.asyncio
async def test_dup_plus_distinct_video_returns_only_distinct_pairs(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Three videos: A and B are dupes (same hash), C is distinct.

    Result should include the A↔C and B↔C cross-content pairs, but never the
    A↔B same-hash pair."""
    dup = "b" * 64
    distinct = "c" * 64
    inc, [a, b, c] = await _seed_incident(
        sessionmaker_, n_videos=3, hashes=[dup, dup, distinct]
    )
    h = _to_signed64(0xFEEDFACEFEEDFACE)
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, h),
        (b, 0, 0.0, h),
        (c, 0, 0.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    pair_keys = {frozenset({g.video_a_id, g.video_b_id}) for g in out.groups}
    assert frozenset({a, b}) not in pair_keys, "dupe pair must not appear"
    assert frozenset({a, c}) in pair_keys
    assert frozenset({b, c}) in pair_keys
    assert len(out.groups) == 2


@pytest.mark.asyncio
async def test_null_hash_pairs_still_match(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Videos whose hash job hasn't completed yet still participate.

    The filter only kicks in when both sides have a non-null, equal hash."""
    inc, [a, b] = await _seed_incident(
        sessionmaker_, n_videos=2, hashes=[None, None]
    )
    h = _to_signed64(0x1122334411223344)
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, h),
        (b, 0, 0.0, h),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0)
    assert out.total_pairs == 1


# ---------------------------------------------------------------------------
# Endpoint
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_endpoint_returns_404_for_unknown_incident(client: AsyncClient):
    res = await client.get("/api/incidents/does-not-exist/scene-matches")
    assert res.status_code == 404


@pytest.mark.asyncio
async def test_endpoint_returns_empty_for_incident_with_no_phashes(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, _ = await _seed_incident(sessionmaker_, n_videos=2)
    res = await client.get(f"/api/incidents/{inc}/scene-matches")
    assert res.status_code == 200
    body = res.json()
    assert body["incident_id"] == inc
    assert body["threshold"] == DEFAULT_HAMMING_THRESHOLD
    assert body["total_pairs"] == 0
    assert body["groups"] == []


@pytest.mark.asyncio
async def test_endpoint_accepts_threshold_query(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    base = _to_signed64(0xAAAAAAAAAAAAAAAA)
    near = _to_signed64(0xAAAAAAAAAAAAAAAB)  # distance 1
    await _seed_phashes(sessionmaker_, [
        (a, 0, 0.0, base),
        (b, 0, 0.0, near),
    ])
    # threshold=0 → no match
    res0 = await client.get(f"/api/incidents/{inc}/scene-matches?threshold=0")
    assert res0.status_code == 200
    assert res0.json()["total_pairs"] == 0
    # threshold=1 → match
    res1 = await client.get(f"/api/incidents/{inc}/scene-matches?threshold=1")
    assert res1.status_code == 200
    body1 = res1.json()
    assert body1["total_pairs"] == 1
    assert body1["groups"][0]["pairs"][0]["distance"] == 1
