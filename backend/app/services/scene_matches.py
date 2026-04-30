"""Cross-video scene-match suggestions via perceptual-hash Hamming distance.

Match flow:
    1. Load every ``video_phashes`` row for the incident's videos.
    2. Build a ``uint64`` NumPy array of hashes + parallel arrays for
       ``video_id`` (as int8 index) and ``seconds``.
    3. For each unordered pair of videos in the incident, all-pairs XOR +
       popcount; take the entries below ``threshold``.
    4. Collapse adjacent same-pair matches (consecutive samples on both A and
       B side) into bands. The phash sampling is per-second, so adjacency in
       sample index ⇒ adjacency in seconds.

Matching is brute-force in NumPy. At 50 videos × 600 hashes (worst case for
v1) = 30k entries, that's ~450M XORs, sub-second on any modern CPU. Skip the
BK-tree until we have evidence we need it.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Video, VideoPhash, phash_to_unsigned64

from app.schemas.scene_match import (
    IncidentSceneMatches,
    SceneMatchGroup,
    SceneMatchPair,
)


# Default threshold tuned for imagehash.phash @ 64 bits. Below ~10 the false-
# positive rate is low; above ~14 you start picking up matches that humans
# wouldn't agree with. Investigators verify visually so we err loose.
DEFAULT_HAMMING_THRESHOLD = 10

# Sample adjacency tolerance (in seconds) for collapsing per-frame matches
# into bands. The phash sampler emits at integer-second buckets, so two
# samples within ``BAND_GAP_S`` of each other are treated as the same band.
BAND_GAP_S = 2.0


@dataclass
class _Sample:
    video_id: str
    frame_number: int
    seconds: float
    phash: int  # signed 64-bit as stored


def _popcount64(arr: np.ndarray) -> np.ndarray:
    """Vectorised 64-bit popcount on a uint64 array.

    Uses the SWAR trick (popcount(2-bit), then 4-bit, then 8-bit, etc.) so we
    don't need ``np.unpackbits`` (which would 8x the memory).
    """
    a = arr.astype(np.uint64, copy=True)
    m1 = np.uint64(0x5555555555555555)
    m2 = np.uint64(0x3333333333333333)
    m4 = np.uint64(0x0F0F0F0F0F0F0F0F)
    h01 = np.uint64(0x0101010101010101)
    a = a - ((a >> np.uint64(1)) & m1)
    a = (a & m2) + ((a >> np.uint64(2)) & m2)
    a = (a + (a >> np.uint64(4))) & m4
    return ((a * h01) >> np.uint64(56)).astype(np.int32)


def _band_contains_point(band: dict, a_secs: float, b_secs: float) -> bool:
    in_a = (
        band["a_start_secs"] - BAND_GAP_S <= a_secs <= band["a_end_secs"] + BAND_GAP_S
    )
    in_b = (
        band["b_start_secs"] - BAND_GAP_S <= b_secs <= band["b_end_secs"] + BAND_GAP_S
    )
    return in_a and in_b


def _extend_band(
    band: dict,
    a_frame: int,
    a_secs: float,
    b_frame: int,
    b_secs: float,
    dist: int,
) -> None:
    if a_secs < band["a_start_secs"]:
        band["a_start_secs"] = a_secs
        band["a_start_frame"] = a_frame
    if a_secs > band["a_end_secs"]:
        band["a_end_secs"] = a_secs
        band["a_end_frame"] = a_frame
    if b_secs < band["b_start_secs"]:
        band["b_start_secs"] = b_secs
        band["b_start_frame"] = b_frame
    if b_secs > band["b_end_secs"]:
        band["b_end_secs"] = b_secs
        band["b_end_frame"] = b_frame
    band["distance"] = min(band["distance"], dist)


def _merge_two_bands(target: dict, other: dict) -> None:
    if other["a_start_secs"] < target["a_start_secs"]:
        target["a_start_secs"] = other["a_start_secs"]
        target["a_start_frame"] = other["a_start_frame"]
    if other["a_end_secs"] > target["a_end_secs"]:
        target["a_end_secs"] = other["a_end_secs"]
        target["a_end_frame"] = other["a_end_frame"]
    if other["b_start_secs"] < target["b_start_secs"]:
        target["b_start_secs"] = other["b_start_secs"]
        target["b_start_frame"] = other["b_start_frame"]
    if other["b_end_secs"] > target["b_end_secs"]:
        target["b_end_secs"] = other["b_end_secs"]
        target["b_end_frame"] = other["b_end_frame"]
    target["distance"] = min(target["distance"], other["distance"])


def _collapse_bands(
    raw: list[tuple[int, int, int, float, int, float, int]],
) -> list[SceneMatchPair]:
    """Collapse per-sample matches into bands.

    A *band* is any cluster of pair-matches whose a-times and b-times both lie
    within ``BAND_GAP_S`` of the cluster's running envelope. This handles the
    common case of two clips sharing a static moment, which produces a full
    cross-product of pairs (e.g. clip A seconds 0–2 × clip B seconds 60–62 =
    nine raw matches that collapse to one band).

    A pair that's within tolerance of *more than one* existing band is a
    *bridge*: it implies those bands describe the same underlying moment and
    should fuse. Greedy first-match-wins gets bridges wrong — we explicitly
    fuse all touched bands and then absorb the new pair into the union.

    Input rows: ``(a_idx, b_idx, a_frame, a_seconds, b_frame, b_seconds, dist)``.
    Callers pre-sort by ``(a_seconds, b_seconds)`` so band insertion is
    stable across runs.
    """
    if not raw:
        return []
    bands: list[dict] = []
    for _a_idx, _b_idx, a_frame, a_secs, b_frame, b_secs, dist in raw:
        # All bands the pair could plausibly join.
        touching_idx = [
            i for i, band in enumerate(bands)
            if _band_contains_point(band, a_secs, b_secs)
        ]
        if not touching_idx:
            bands.append({
                "a_start_frame": a_frame,
                "a_start_secs": a_secs,
                "a_end_frame": a_frame,
                "a_end_secs": a_secs,
                "b_start_frame": b_frame,
                "b_start_secs": b_secs,
                "b_end_frame": b_frame,
                "b_end_secs": b_secs,
                "distance": dist,
            })
            continue
        # Fuse all touched bands into the first one, then absorb the pair.
        primary = bands[touching_idx[0]]
        for i in touching_idx[1:]:
            _merge_two_bands(primary, bands[i])
        # Drop the now-merged secondaries (in reverse so indices stay valid).
        for i in sorted(touching_idx[1:], reverse=True):
            del bands[i]
        _extend_band(primary, a_frame, a_secs, b_frame, b_secs, dist)

    return [
        SceneMatchPair(
            a_start_frame=b["a_start_frame"],
            a_start_seconds=round(b["a_start_secs"], 3),
            a_end_frame=b["a_end_frame"],
            a_end_seconds=round(b["a_end_secs"], 3),
            b_start_frame=b["b_start_frame"],
            b_start_seconds=round(b["b_start_secs"], 3),
            b_end_frame=b["b_end_frame"],
            b_end_seconds=round(b["b_end_secs"], 3),
            distance=int(b["distance"]),
        )
        for b in bands
    ]


async def compute_incident_scene_matches(
    session: AsyncSession,
    incident_id: str,
    *,
    threshold: int = DEFAULT_HAMMING_THRESHOLD,
) -> IncidentSceneMatches:
    """Compute all cross-video scene matches for one incident.

    Pairs of videos whose ``original_hash`` is identical are skipped — they're
    re-uploads of the same source file, not different angles, and they'd
    swamp the moments list with trivially-perfect matches (every floor sample
    pairs at distance 0). Use the ``/duplicates`` endpoint for finding those.
    """
    # Load id + hash for every video in the incident.
    video_rows = await session.execute(
        select(Video.id, Video.original_hash).where(Video.incident_id == incident_id)
    )
    id_to_hash: dict[str, str | None] = {vid: h for vid, h in video_rows.all()}
    video_ids = list(id_to_hash.keys())
    if len(video_ids) < 2:
        return IncidentSceneMatches(
            incident_id=incident_id, threshold=threshold, total_pairs=0, groups=[]
        )

    res = await session.execute(
        select(VideoPhash.video_id, VideoPhash.frame_number, VideoPhash.seconds, VideoPhash.phash)
        .where(VideoPhash.video_id.in_(video_ids))
        .order_by(VideoPhash.video_id.asc(), VideoPhash.seconds.asc())
    )
    rows = res.all()
    if not rows:
        return IncidentSceneMatches(
            incident_id=incident_id, threshold=threshold, total_pairs=0, groups=[]
        )

    samples: list[_Sample] = [
        _Sample(
            video_id=str(vid),
            frame_number=int(frame),
            seconds=float(secs),
            phash=int(ph),
        )
        for vid, frame, secs, ph in rows
    ]
    by_video: dict[str, list[int]] = defaultdict(list)
    for i, s in enumerate(samples):
        by_video[s.video_id].append(i)

    hashes_u64 = np.fromiter(
        (phash_to_unsigned64(s.phash) for s in samples),
        dtype=np.uint64,
        count=len(samples),
    )

    groups: list[SceneMatchGroup] = []
    total_pairs = 0
    sorted_video_ids = sorted(by_video.keys())
    for ai in range(len(sorted_video_ids)):
        for bi in range(ai + 1, len(sorted_video_ids)):
            a_id = sorted_video_ids[ai]
            b_id = sorted_video_ids[bi]
            ha = id_to_hash.get(a_id)
            hb = id_to_hash.get(b_id)
            if ha is not None and hb is not None and ha == hb:
                continue
            idx_a = np.array(by_video[a_id], dtype=np.int64)
            idx_b = np.array(by_video[b_id], dtype=np.int64)
            if idx_a.size == 0 or idx_b.size == 0:
                continue
            ha = hashes_u64[idx_a][:, None]            # (Na, 1)
            hb = hashes_u64[idx_b][None, :]            # (1, Nb)
            dist = _popcount64(np.bitwise_xor(ha, hb))  # (Na, Nb)
            mask = dist <= threshold
            if not mask.any():
                continue
            ai_pos, bi_pos = np.nonzero(mask)
            raw: list[tuple[int, int, int, float, int, float, int]] = []
            for pa, pb in zip(ai_pos.tolist(), bi_pos.tolist()):
                sa = samples[idx_a[pa]]
                sb = samples[idx_b[pb]]
                raw.append((
                    pa, pb,
                    sa.frame_number, sa.seconds,
                    sb.frame_number, sb.seconds,
                    int(dist[pa, pb]),
                ))
            raw.sort(key=lambda r: (r[3], r[5]))
            pairs = _collapse_bands(raw)
            if not pairs:
                continue
            total_pairs += len(pairs)
            groups.append(SceneMatchGroup(
                video_a_id=a_id, video_b_id=b_id, pairs=pairs
            ))

    return IncidentSceneMatches(
        incident_id=incident_id,
        threshold=threshold,
        total_pairs=total_pairs,
        groups=groups,
    )


__all__ = [
    "DEFAULT_HAMMING_THRESHOLD",
    "compute_incident_scene_matches",
]


# Re-exported for tests.
def _popcount64_for_tests(arr: Iterable[int]) -> list[int]:
    a = np.array(list(arr), dtype=np.uint64)
    return [int(x) for x in _popcount64(a)]
