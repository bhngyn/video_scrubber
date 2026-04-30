"""Tests for the cross-video scene-match suggestion service + endpoint.

The service computes cosine similarity over DINOv2 frame embeddings. The
fixtures here construct simple, hand-rolled L2-normalized vectors so we can
control exactly which sample pairs are "the same scene" without depending
on the real encoder.
"""
from __future__ import annotations

from datetime import datetime, timezone

import numpy as np
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import (
    Incident,
    Video,
    VideoFrameEmbedding,
    new_id,
)
from video_explorer_common.vision import DEFAULT_ENCODER, embedding_dim

from app.services.scene_matches import (
    DEFAULT_COSINE_THRESHOLD,
    compute_incident_scene_matches,
)


_DIM = embedding_dim(DEFAULT_ENCODER)


def _vec(seed: int, *, jitter: float = 0.0) -> bytes:
    """Build a deterministic L2-normalized float32-LE embedding blob.

    ``seed`` picks the direction (so different seeds → different scenes).
    ``jitter`` adds small Gaussian noise so two "near identical" frames
    don't have a degenerate cosine of exactly 1.0 — a more realistic stand-in
    for real-encoder output.
    """
    rng = np.random.default_rng(seed)
    v = rng.standard_normal(_DIM).astype(np.float32)
    if jitter:
        v = v + rng.standard_normal(_DIM).astype(np.float32) * jitter
    n = float(np.linalg.norm(v))
    if n > 0:
        v = v / n
    return v.astype("<f4").tobytes()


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


async def _seed_embeddings(
    sm: async_sessionmaker[AsyncSession],
    rows: list[tuple[str, int, float, bytes]],
    *,
    encoder: str = DEFAULT_ENCODER,
) -> None:
    async with sm() as s:
        for vid, frame, secs, emb in rows:
            s.add(
                VideoFrameEmbedding(
                    video_id=vid,
                    frame_number=frame,
                    seconds=secs,
                    encoder=encoder,
                    embedding=emb,
                )
            )
        await s.commit()


@pytest.mark.asyncio
async def test_no_matches_when_only_one_video(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, vids = await _seed_incident(sessionmaker_, n_videos=1)
    await _seed_embeddings(sessionmaker_, [(vids[0], 0, 0.0, _vec(1))])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc)
    assert out.total_pairs == 0
    assert out.groups == []


@pytest.mark.asyncio
async def test_identical_embeddings_match(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    e = _vec(7)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
        (b, 0, 0.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
    assert out.total_pairs == 1
    assert len(out.groups) == 1
    grp = out.groups[0]
    assert {grp.video_a_id, grp.video_b_id} == {a, b}
    # Identical L2-normalized vectors → cosine 1.0 (modulo float32 noise).
    assert grp.pairs[0].similarity == pytest.approx(1.0, abs=1e-5)


@pytest.mark.asyncio
async def test_threshold_filters_distant_pairs(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A loose threshold lets weakly-similar vectors through; a tight one doesn't.

    Same base direction with a noticeable jitter gives a moderate cosine
    (well below 1.0 but well above 0.5), so a threshold of 0.5 passes and
    a threshold of 0.99 doesn't."""
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, _vec(11)),
        (b, 0, 0.0, _vec(11, jitter=0.5)),
    ])
    async with sessionmaker_() as s:
        loose = await compute_incident_scene_matches(s, inc, threshold=0.5)
        tight = await compute_incident_scene_matches(s, inc, threshold=0.99)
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
    e = _vec(99)
    await _seed_embeddings(sessionmaker_, [
        (v_early, 0, 0.0, e),
        (v_early, 30, 1.0, e),
        (v_early, 60, 2.0, e),
        (v_late, 1800, 60.0, e),
        (v_late, 1830, 61.0, e),
        (v_late, 1860, 62.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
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
    e = _vec(123)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
        (a, 60, 2.0, e),
        (a, 120, 4.0, e),
        (b, 1800, 60.0, e),
        (b, 1860, 62.0, e),
        (b, 1920, 64.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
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
    e = _vec(321)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
        (a, 900, 30.0, e),
        (b, 0, 0.0, e),
        (b, 900, 30.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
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

    Without the filter this would produce one perfect-match group (similarity
    1.0) that the user has no use for — they want to see cross-camera
    correlations, not their own re-uploads."""
    same = "a" * 64  # any non-null SHA-256-shaped string works
    inc, [a, b] = await _seed_incident(
        sessionmaker_, n_videos=2, hashes=[same, same]
    )
    e = _vec(456)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
        (b, 0, 0.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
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
    e = _vec(789)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
        (b, 0, 0.0, e),
        (c, 0, 0.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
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
    e = _vec(1011)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
        (b, 0, 0.0, e),
    ])
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.99)
    assert out.total_pairs == 1


@pytest.mark.asyncio
async def test_encoder_filter_skips_other_encoder_rows(
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """Embeddings written by a different encoder must not pair against rows
    from the active encoder — bytes are not comparable across encoders."""
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    e = _vec(2)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, e),
    ], encoder=DEFAULT_ENCODER)
    # Same vector under a different encoder name.
    await _seed_embeddings(
        sessionmaker_,
        [(b, 0, 0.0, e)],
        encoder="some_other_encoder",
    )
    async with sessionmaker_() as s:
        out = await compute_incident_scene_matches(s, inc, threshold=0.0)
    assert out.total_pairs == 0


# ---------------------------------------------------------------------------
# Endpoint
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_endpoint_returns_404_for_unknown_incident(client: AsyncClient):
    res = await client.get("/api/incidents/does-not-exist/scene-matches")
    assert res.status_code == 404


@pytest.mark.asyncio
async def test_endpoint_returns_empty_for_incident_with_no_embeddings(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    inc, _ = await _seed_incident(sessionmaker_, n_videos=2)
    res = await client.get(f"/api/incidents/{inc}/scene-matches")
    assert res.status_code == 200
    body = res.json()
    assert body["incident_id"] == inc
    assert body["threshold"] == DEFAULT_COSINE_THRESHOLD
    assert body["total_pairs"] == 0
    assert body["groups"] == []


@pytest.mark.asyncio
async def test_endpoint_accepts_threshold_query(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
):
    """A loose query threshold passes a moderately-similar pair; a tight
    threshold rejects it. Same base direction + jitter gives a predictable
    cosine well above 0.5 and well below 1.0."""
    inc, [a, b] = await _seed_incident(sessionmaker_, n_videos=2)
    await _seed_embeddings(sessionmaker_, [
        (a, 0, 0.0, _vec(50)),
        (b, 0, 0.0, _vec(50, jitter=0.5)),
    ])
    # threshold=0.99 → no match (jittered pair sits below 0.99).
    res_tight = await client.get(
        f"/api/incidents/{inc}/scene-matches?threshold=0.99"
    )
    assert res_tight.status_code == 200
    assert res_tight.json()["total_pairs"] == 0
    # threshold=0.5 → match passes (jittered pair sits well above 0.5).
    res_loose = await client.get(
        f"/api/incidents/{inc}/scene-matches?threshold=0.5"
    )
    assert res_loose.status_code == 200
    body = res_loose.json()
    assert body["total_pairs"] == 1
    assert "similarity" in body["groups"][0]["pairs"][0]
