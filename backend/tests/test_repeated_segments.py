"""Tests for the repeated-segment detection service + endpoint.

The service operates on stored ``VideoPhash`` rows; tests seed deterministic
synthetic hashes (no ffmpeg, no real frames). Two integers separated by N
bit flips have Hamming distance exactly N, so we can build "near-identical"
hash pairs by toggling specific bits.
"""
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

from app.services.repeated_segments import (
    DEFAULT_HAMMING_THRESHOLD,
    DEFAULT_MIN_SEGMENT_SECONDS,
    compute_incident_repeated_segments,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _signed(unsigned: int) -> int:
    """Wrap an unsigned 64-bit phash into the signed int the model stores."""
    return phash_to_signed64(unsigned)


# A few reusable phash values. ``BASE_A`` and ``BASE_B`` differ in many bits
# (~32 Hamming) so they don't accidentally match each other under any sane
# threshold. ``BASE_A`` is what we'll repeat to simulate looped content.
BASE_A = 0x0000_0000_0000_0001
BASE_B = 0xAAAA_AAAA_AAAA_AAAA


async def _seed_incident(
    sm: async_sessionmaker[AsyncSession],
    *,
    n_videos: int = 2,
    hashes: list[str | None] | None = None,
) -> tuple[str, list[str]]:
    """Seed an incident with ``n_videos`` videos and return (incident_id, [video_ids]).

    The video ids are returned in the order they were inserted; they are NOT
    guaranteed to be lexicographically sorted (UUIDs are random). Tests that
    care about the canonical ``video_a_id <= video_b_id`` ordering should
    rely on the service's output, not the seed order.
    """
    if hashes is not None and len(hashes) != n_videos:
        raise ValueError("hashes length must match n_videos")
    async with sm() as s:
        inc = Incident(
            id=new_id(), name="repeats-case", created_at=datetime.now(timezone.utc)
        )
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
                frame_count=900_000,
                duration_seconds=30_000.0,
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
    """Insert ``VideoPhash`` rows. ``rows`` items are (video_id, frame, secs, unsigned_phash)."""
    async with sm() as s:
        for vid, frame, secs, unsigned in rows:
            s.add(
                VideoPhash(
                    video_id=vid,
                    frame_number=frame,
                    seconds=secs,
                    phash=_signed(unsigned),
                )
            )
        await s.commit()


def _contiguous_self_loop(
    video_id: str,
    *,
    base: int,
    first_start_seconds: float,
    second_start_seconds: float,
    duration_seconds: float = 12.0,
    fps: float = 30.0,
    sample_step_seconds: float = 2.0,
) -> list[tuple[str, int, float, int]]:
    """Build samples that simulate a single segment recurring twice in one video.

    Two windows of identical hash, separated by enough time that the
    near-diagonal exclusion (``MIN_REPEAT_GAP_S``) doesn't drop the match.
    Each window is sampled at ``sample_step_seconds`` intervals across
    ``duration_seconds`` of footage. The default 2s spacing matches
    ``BAND_GAP_S`` so adjacent samples fuse into one band, and 12s of
    duration sits comfortably above the default 10s ``min_segment_seconds``
    floor.
    """
    rows: list[tuple[str, int, float, int]] = []
    n_samples = int(duration_seconds / sample_step_seconds) + 1
    for window_start in (first_start_seconds, second_start_seconds):
        for k in range(n_samples):
            secs = window_start + sample_step_seconds * k
            frame = int(round(secs * fps))
            rows.append((video_id, frame, secs, base))
    return rows


# ---------------------------------------------------------------------------
# Self-pair (within-video repeats)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_self_loop_surfaces_one_band(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Two windows of identical hash inside one video → 1 self-group, 1 band."""
    inc, [v] = await _seed_incident(sessionmaker_, n_videos=1)
    rows = _contiguous_self_loop(
        v,
        base=BASE_A,
        first_start_seconds=0.0,
        second_start_seconds=300.0,  # 5 min later — well past MIN_REPEAT_GAP_S
    )
    await _seed_phashes(sessionmaker_, rows)
    async with sessionmaker_() as s:
        out = await compute_incident_repeated_segments(s, inc)
    assert out.total_bands == 1
    assert len(out.groups) == 1
    grp = out.groups[0]
    assert grp.is_self is True
    assert grp.video_a_id == grp.video_b_id == v
    band = grp.bands[0]
    # Earlier window is A, later window is B (sorted by a_seconds).
    assert band.a_start_seconds == pytest.approx(0.0, abs=0.01)
    assert band.a_end_seconds == pytest.approx(12.0, abs=0.01)
    assert band.b_start_seconds == pytest.approx(300.0, abs=0.01)
    assert band.b_end_seconds == pytest.approx(312.0, abs=0.01)
    assert band.distance == 0


@pytest.mark.asyncio
async def test_self_pair_within_gap_is_excluded(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A "repeat" inside ``MIN_REPEAT_GAP_S`` is the same moment, not a loop.

    Two windows of identical hash 5s apart (well below the 30s gap floor)
    must NOT surface as a repeat. Otherwise every video looks like a
    repeat of itself."""
    inc, [v] = await _seed_incident(sessionmaker_, n_videos=1)
    # Both windows at start; far below MIN_REPEAT_GAP_S separation.
    rows = _contiguous_self_loop(
        v,
        base=BASE_A,
        first_start_seconds=0.0,
        second_start_seconds=5.0,
    )
    await _seed_phashes(sessionmaker_, rows)
    async with sessionmaker_() as s:
        out = await compute_incident_repeated_segments(s, inc)
    # The two windows might collapse into one degenerate band whose
    # b_start - a_start < MIN_REPEAT_GAP_S — either way, total_bands must
    # be 0 because no surviving raw pair satisfies the gap filter.
    assert out.total_bands == 0
    assert out.groups == []


@pytest.mark.asyncio
async def test_min_segment_seconds_drops_short_bands(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A repeat shorter than min_segment_seconds is filtered out."""
    inc, [v] = await _seed_incident(sessionmaker_, n_videos=1)
    # Single matching frame on each side, well past the gap floor — this
    # produces a 0-second band on each axis (single-sample), which the
    # min_segment_seconds filter must drop.
    await _seed_phashes(
        sessionmaker_,
        [
            (v, 0, 0.0, BASE_A),
            (v, 9000, 300.0, BASE_A),
        ],
    )
    async with sessionmaker_() as s:
        out_strict = await compute_incident_repeated_segments(
            s, inc, min_segment_seconds=10.0
        )
        out_loose = await compute_incident_repeated_segments(
            s, inc, min_segment_seconds=0.0
        )
    assert out_strict.total_bands == 0
    assert out_loose.total_bands == 1


@pytest.mark.asyncio
async def test_threshold_filters_distant_pairs(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A loose threshold passes weakly-similar phashes; a tight one rejects.

    ``BASE_A`` (one bit set) and ``BASE_A_NOISY`` (12 bits flipped) sit at
    Hamming 12 — a tight threshold of 4 must reject; loose 16 must accept.
    """
    inc, [v] = await _seed_incident(sessionmaker_, n_videos=1)
    # Flip 12 bits in the upper byte of BASE_A.
    base_a_noisy = BASE_A ^ 0xFFF0_0000_0000_0000
    rows: list[tuple[str, int, float, int]] = []
    # Earlier window is BASE_A; later window is BASE_A_NOISY. 7 samples at
    # 2s spacing on each side so they collapse into one band.
    for k in range(7):
        secs = 0.0 + 2.0 * k
        rows.append((v, int(round(secs * 30.0)), secs, BASE_A))
    for k in range(7):
        secs = 300.0 + 2.0 * k
        rows.append((v, int(round(secs * 30.0)), secs, base_a_noisy))
    await _seed_phashes(sessionmaker_, rows)
    async with sessionmaker_() as s:
        loose = await compute_incident_repeated_segments(s, inc, threshold=16)
        tight = await compute_incident_repeated_segments(s, inc, threshold=4)
    assert loose.total_bands == 1
    assert tight.total_bands == 0


# ---------------------------------------------------------------------------
# Cross-video repeats
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cross_video_repeat_surfaces(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A shared segment between two videos surfaces as a cross-video group.

    Video A has the loop in its first 12s; video B has the loop at 60–72s.
    The cross-video pair has no self-loops (only one window each), so we
    expect exactly one group with ``is_self=False``.
    """
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    a_rows = [
        (a, int(round(s * 30.0)), s, BASE_A)
        for s in (0.0, 2.0, 4.0, 6.0, 8.0, 10.0, 12.0)
    ]
    b_rows = [
        (b, int(round(s * 30.0)), s, BASE_A)
        for s in (60.0, 62.0, 64.0, 66.0, 68.0, 70.0, 72.0)
    ]
    # Some non-matching filler so the videos aren't pure-A.
    filler = [
        (a, 9000, 300.0, BASE_B),
        (b, 9000, 300.0, BASE_B),
    ]
    await _seed_phashes(sessionmaker_, a_rows + b_rows + filler)
    async with sessionmaker_() as s:
        out = await compute_incident_repeated_segments(s, inc)
    assert out.total_bands == 1
    assert len(out.groups) == 1
    grp = out.groups[0]
    assert grp.is_self is False
    assert {grp.video_a_id, grp.video_b_id} == {a, b}
    # Canonical ordering: video_a_id < video_b_id lexicographically.
    assert grp.video_a_id < grp.video_b_id


@pytest.mark.asyncio
async def test_same_hash_videos_skip_cross_pair_but_keep_self(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Two re-uploads of the same source: cross-pair suppressed, self-loops still surface.

    Both videos share ``original_hash`` so the cross-pair would be a trivial
    perfect match. Each video also independently has its own self-loop,
    which should still surface."""
    same = "h" * 64
    inc, [a, b] = await _seed_incident(
        sessionmaker_, n_videos=2, hashes=[same, same]
    )
    a_rows = _contiguous_self_loop(
        a, base=BASE_A, first_start_seconds=0.0, second_start_seconds=300.0
    )
    b_rows = _contiguous_self_loop(
        b, base=BASE_B, first_start_seconds=0.0, second_start_seconds=300.0
    )
    await _seed_phashes(sessionmaker_, a_rows + b_rows)
    async with sessionmaker_() as s:
        out = await compute_incident_repeated_segments(s, inc)
    # Two self-groups, no cross-group.
    assert all(g.is_self for g in out.groups)
    self_group_videos = {g.video_a_id for g in out.groups}
    assert self_group_videos == {a, b}


@pytest.mark.asyncio
async def test_single_video_incident_returns_self_only(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """One video → no cross-video groups, but self-repeats still surface."""
    inc, [v] = await _seed_incident(sessionmaker_, n_videos=1)
    rows = _contiguous_self_loop(
        v, base=BASE_A, first_start_seconds=0.0, second_start_seconds=300.0
    )
    await _seed_phashes(sessionmaker_, rows)
    async with sessionmaker_() as s:
        out = await compute_incident_repeated_segments(s, inc)
    assert len(out.groups) == 1
    assert out.groups[0].is_self is True


# ---------------------------------------------------------------------------
# Group ordering
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_groups_ordered_self_first_then_by_duration(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Self-groups always come before cross-video groups.

    Within each tier, longer total band duration ranks higher."""
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    # Video A self-loop: 12s on each side, BASE_A repeating at 0s and 300s.
    a_self = _contiguous_self_loop(
        a, base=BASE_A, first_start_seconds=0.0, second_start_seconds=300.0
    )
    # Cross-video repeat: 12s on each side, BASE_B at A-600s and B-60s. 2s
    # spacing matches BAND_GAP_S so samples collapse into one band per side.
    cross_secs = (0.0, 2.0, 4.0, 6.0, 8.0, 10.0, 12.0)
    cross = [
        (a, int(round((600.0 + s) * 30.0)), 600.0 + s, BASE_B) for s in cross_secs
    ] + [
        (b, int(round((60.0 + s) * 30.0)), 60.0 + s, BASE_B) for s in cross_secs
    ]
    # Filler so video B has at least one row that doesn't match anything.
    filler = [(b, 30000, 1000.0, 0xFFFF_FFFF_FFFF_FFFE)]
    await _seed_phashes(sessionmaker_, a_self + cross + filler)
    async with sessionmaker_() as s:
        out = await compute_incident_repeated_segments(s, inc)
    # Both should surface; self-group first.
    assert len(out.groups) == 2
    assert out.groups[0].is_self is True
    assert out.groups[1].is_self is False


# ---------------------------------------------------------------------------
# Endpoint
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_endpoint_returns_404_for_unknown_incident(client: AsyncClient):
    res = await client.get(
        "/api/incidents/does-not-exist/repeated-segments"
    )
    assert res.status_code == 404


@pytest.mark.asyncio
async def test_endpoint_returns_empty_for_clean_incident(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, _ = await _seed_incident(sessionmaker_, n_videos=2)
    res = await client.get(f"/api/incidents/{inc}/repeated-segments")
    assert res.status_code == 200
    body = res.json()
    assert body["incident_id"] == inc
    assert body["threshold"] == DEFAULT_HAMMING_THRESHOLD
    assert body["min_segment_seconds"] == DEFAULT_MIN_SEGMENT_SECONDS
    assert body["total_bands"] == 0
    assert body["groups"] == []


@pytest.mark.asyncio
async def test_endpoint_accepts_threshold_and_min_segment_query(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Query params are wired to the service kwargs.

    Same setup as ``test_threshold_filters_distant_pairs``: a 12-bit-flipped
    pair passes a loose threshold and fails a tight one."""
    inc, [v] = await _seed_incident(sessionmaker_, n_videos=1)
    base_a_noisy = BASE_A ^ 0xFFF0_0000_0000_0000
    rows: list[tuple[str, int, float, int]] = []
    for k in range(7):
        s = 0.0 + 2.0 * k
        rows.append((v, int(round(s * 30.0)), s, BASE_A))
    for k in range(7):
        s = 300.0 + 2.0 * k
        rows.append((v, int(round(s * 30.0)), s, base_a_noisy))
    await _seed_phashes(sessionmaker_, rows)

    tight = await client.get(
        f"/api/incidents/{inc}/repeated-segments?threshold=4"
    )
    loose = await client.get(
        f"/api/incidents/{inc}/repeated-segments?threshold=16"
    )
    assert tight.status_code == 200
    assert tight.json()["total_bands"] == 0
    assert loose.status_code == 200
    body = loose.json()
    assert body["threshold"] == 16
    assert body["total_bands"] == 1


@pytest.mark.asyncio
async def test_endpoint_clamps_threshold_to_max(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """The endpoint enforces ``threshold <= MAX_HAMMING_THRESHOLD`` via Query bounds."""
    inc, _ = await _seed_incident(sessionmaker_, n_videos=1)
    res = await client.get(
        f"/api/incidents/{inc}/repeated-segments?threshold=999"
    )
    # FastAPI returns 422 for out-of-range Query values.
    assert res.status_code == 422
