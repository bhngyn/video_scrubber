"""Repeated-segment detection via pHash Hamming.

Investigators receive long videos that are either compilations of livestream
segments OR self-cycling livestreams (the same content loops over the same
source). This service surfaces:

- **self-repeats** — sub-ranges of a single video that recur later in the
  same video
- **cross-video repeats** — sub-ranges shared between two videos in the
  incident as literally the same content (re-encoded loop, not "same scene
  shot from another angle")

We use pHash here, not DINOv2. pHash is precisely tuned for "is this the
same image?" — exactly what livestream loops are. DINOv2 is viewpoint-
invariant, which is the opposite of what we want for literal-repeat
detection (it would over-match similar-but-distinct content). Cross-camera
scene-matches still use DINOv2 because the use case there is genuinely
different (different angles of the same moment).

Algorithm (mirrors :mod:`scene_matches` but with Hamming + self-pair
support):

1. Load every ``VideoPhash`` row for the incident's videos.
2. For each ordered video pair ``(a, b)`` with ``a.id <= b.id``:

   - Build ``uint64`` arrays from each side via ``phash_to_unsigned64``.
   - All-pairs XOR + popcount → integer Hamming distance matrix.
   - Threshold at ``<= threshold`` (default 8 — tighter than reverse-phash's
     14 default; we want literal repeats here).
   - **Self-pair** (``a == b``): keep only the strict upper triangle
     (``i < j``) AND drop pairs whose ``|seconds[j] - seconds[i]| <
     MIN_REPEAT_GAP_S``. Without the gap filter every frame matches itself
     plus its 10s-floor neighbours and the result is "the entire video is
     a repeat of itself".
   - **Cross-video pair**: skip if both sides share a non-null
     ``original_hash`` (re-uploads — `/duplicates` covers those).

3. Feed surviving rows to the shared :mod:`_band_collapse` helper.
4. Drop bands whose duration on either side is ``< min_segment_seconds``
   (single-sample noise filter).
5. Sort groups self-first, then by total band duration descending.

Granularity caveat: pHash sampling caps at 600/video, so on a 9hr video
that's roughly one sample every 54s. Repeats shorter than ~1 minute may
fall between samples and be missed. Fine for typical livestream loops
(minutes-to-hours); if shorter loops become a real need, the follow-up
is bumping the cap or adding a denser sampling pass for very long videos.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import (
    Video,
    VideoPhash,
    phash_to_unsigned64,
)

from app.schemas.repeated_segments import (
    IncidentRepeatedSegments,
    RepeatedSegmentBand,
    RepeatedSegmentGroup,
)
from app.services._band_collapse import collapse_bands
from app.services._phash_math import popcount64


# Default Hamming threshold. Tuned tighter than reverse-phash's 14 because
# the use case here is literal repeats (the same livestream segment played
# twice), not "find this frame somewhere in the library". Re-encoded
# identical content typically lands at Hamming 0–4.
DEFAULT_HAMMING_THRESHOLD = 8

# Anything above this is essentially noise on a 64-bit DCT phash. The API
# enforces this so a wild query can't accidentally return every pair in the
# library.
MAX_HAMMING_THRESHOLD = 32

# Minimum band duration (on either side) to surface to the UI. Below this
# we're mostly looking at single-sample false positives or bands that the
# phash sampler couldn't resolve. The default matches the panel's lower
# slider bound; investigators can dial it up to filter aggressive bands.
DEFAULT_MIN_SEGMENT_SECONDS = 10.0

# Self-pair near-diagonal exclusion. Without this every frame matches
# itself and its 10s-floor neighbours, and the result is "the entire video
# is a repeat of itself". 30s comfortably covers the worst-case sample
# spacing on the 10s-floor + scene-change sampler while still catching
# tightly-spaced loops (e.g. a 1min intro that recurs every 2min).
MIN_REPEAT_GAP_S = 30.0


@dataclass
class _Sample:
    video_id: str
    frame_number: int
    seconds: float
    phash_u64: int


def _bands_to_repeat_bands(
    bands: list[dict],
    *,
    min_segment_seconds: float,
) -> list[RepeatedSegmentBand]:
    """Convert generic band dicts to wire-shape ``RepeatedSegmentBand``.

    Drops bands whose duration on either side is below
    ``min_segment_seconds`` — a band that's tight on one axis but only one
    sample on the other is a single-frame coincidence, not a repeated
    segment.
    """
    out: list[RepeatedSegmentBand] = []
    for b in bands:
        a_dur = float(b["a_end_secs"]) - float(b["a_start_secs"])
        b_dur = float(b["b_end_secs"]) - float(b["b_start_secs"])
        if a_dur < min_segment_seconds or b_dur < min_segment_seconds:
            continue
        out.append(
            RepeatedSegmentBand(
                a_start_frame=int(b["a_start_frame"]),
                a_start_seconds=round(float(b["a_start_secs"]), 3),
                a_end_frame=int(b["a_end_frame"]),
                a_end_seconds=round(float(b["a_end_secs"]), 3),
                b_start_frame=int(b["b_start_frame"]),
                b_start_seconds=round(float(b["b_start_secs"]), 3),
                b_end_frame=int(b["b_end_frame"]),
                b_end_seconds=round(float(b["b_end_secs"]), 3),
                distance=int(b["distance"]),
            )
        )
    return out


def _group_total_band_duration(group: RepeatedSegmentGroup) -> float:
    """Sum of band durations (a-side) — used as the group ranking key."""
    return sum(
        float(band.a_end_seconds) - float(band.a_start_seconds)
        for band in group.bands
    )


async def compute_incident_repeated_segments(
    session: AsyncSession,
    incident_id: str,
    *,
    threshold: int = DEFAULT_HAMMING_THRESHOLD,
    min_segment_seconds: float = DEFAULT_MIN_SEGMENT_SECONDS,
) -> IncidentRepeatedSegments:
    """Compute repeated segments (self + cross-video) for one incident.

    Pairs of videos whose ``original_hash`` is identical are skipped — they're
    re-uploads of the same source file, so every pHash matches and the result
    drowns the panel. ``/duplicates`` is the right surface for those.
    Self-repeats on each individual video still surface even when its hash
    twin is in the same incident.
    """
    threshold = max(0, min(MAX_HAMMING_THRESHOLD, int(threshold)))
    min_segment_seconds = max(0.0, float(min_segment_seconds))

    # Load id + hash for every video in the incident so we can skip
    # cross-video pairs whose source files are identical.
    video_rows = await session.execute(
        select(Video.id, Video.original_hash).where(Video.incident_id == incident_id)
    )
    id_to_hash: dict[str, str | None] = {vid: h for vid, h in video_rows.all()}
    video_ids = list(id_to_hash.keys())
    if not video_ids:
        return IncidentRepeatedSegments(
            incident_id=incident_id,
            threshold=threshold,
            min_segment_seconds=min_segment_seconds,
            total_bands=0,
            groups=[],
        )

    res = await session.execute(
        select(
            VideoPhash.video_id,
            VideoPhash.frame_number,
            VideoPhash.seconds,
            VideoPhash.phash,
        )
        .where(VideoPhash.video_id.in_(video_ids))
        .order_by(
            VideoPhash.video_id.asc(),
            VideoPhash.seconds.asc(),
        )
    )
    rows = res.all()
    if not rows:
        return IncidentRepeatedSegments(
            incident_id=incident_id,
            threshold=threshold,
            min_segment_seconds=min_segment_seconds,
            total_bands=0,
            groups=[],
        )

    samples: list[_Sample] = [
        _Sample(
            video_id=str(vid),
            frame_number=int(frame),
            seconds=float(secs),
            phash_u64=phash_to_unsigned64(int(phash)),
        )
        for vid, frame, secs, phash in rows
    ]
    by_video: dict[str, list[int]] = defaultdict(list)
    for i, s in enumerate(samples):
        by_video[s.video_id].append(i)

    sorted_video_ids = sorted(by_video.keys())
    groups: list[RepeatedSegmentGroup] = []
    total_bands = 0

    for ai in range(len(sorted_video_ids)):
        for bi in range(ai, len(sorted_video_ids)):
            a_id = sorted_video_ids[ai]
            b_id = sorted_video_ids[bi]
            is_self = ai == bi

            if not is_self:
                ha = id_to_hash.get(a_id)
                hb = id_to_hash.get(b_id)
                if ha is not None and hb is not None and ha == hb:
                    continue

            idx_a = np.array(by_video[a_id], dtype=np.int64)
            idx_b = np.array(by_video[b_id], dtype=np.int64)
            if idx_a.size == 0 or idx_b.size == 0:
                continue
            # On a self-pair we'd otherwise need only the upper triangle, but
            # the full XOR matrix is fine — we mask the redundant half below.
            hashes_a = np.fromiter(
                (samples[i].phash_u64 for i in idx_a.tolist()),
                dtype=np.uint64,
                count=idx_a.size,
            )
            hashes_b = np.fromiter(
                (samples[i].phash_u64 for i in idx_b.tolist()),
                dtype=np.uint64,
                count=idx_b.size,
            )
            # XOR via NumPy broadcasting: (Na, 1) ^ (1, Nb) -> (Na, Nb).
            xor = np.bitwise_xor(hashes_a[:, None], hashes_b[None, :])
            dist = popcount64(xor)
            mask = dist <= threshold
            if is_self:
                # Strict upper triangle only — i == j is the trivial self-match.
                tri = np.triu(np.ones_like(mask, dtype=bool), k=1)
                mask = mask & tri
                # And drop near-diagonal pairs (a frame "matching" itself ±gap).
                secs_a = np.array(
                    [samples[i].seconds for i in idx_a.tolist()],
                    dtype=np.float64,
                )
                secs_b = np.array(
                    [samples[i].seconds for i in idx_b.tolist()],
                    dtype=np.float64,
                )
                gap = np.abs(secs_a[:, None] - secs_b[None, :]) >= MIN_REPEAT_GAP_S
                mask = mask & gap
            if not mask.any():
                continue

            ai_pos, bi_pos = np.nonzero(mask)
            raw: list[tuple[int, float, int, float, float]] = []
            for pa, pb in zip(ai_pos.tolist(), bi_pos.tolist()):
                sa = samples[idx_a[pa]]
                sb = samples[idx_b[pb]]
                raw.append((
                    sa.frame_number, sa.seconds,
                    sb.frame_number, sb.seconds,
                    float(dist[pa, pb]),
                ))
            raw.sort(key=lambda r: (r[1], r[3]))
            band_dicts = collapse_bands(raw)
            bands_out = _bands_to_repeat_bands(
                band_dicts, min_segment_seconds=min_segment_seconds
            )
            if not bands_out:
                continue
            total_bands += len(bands_out)
            groups.append(
                RepeatedSegmentGroup(
                    video_a_id=a_id,
                    video_b_id=b_id,
                    is_self=is_self,
                    bands=bands_out,
                )
            )

    # Self-groups first, then cross-video; within each tier, longest first.
    groups.sort(
        key=lambda g: (
            0 if g.is_self else 1,
            -_group_total_band_duration(g),
        )
    )

    return IncidentRepeatedSegments(
        incident_id=incident_id,
        threshold=threshold,
        min_segment_seconds=min_segment_seconds,
        total_bands=total_bands,
        groups=groups,
    )


__all__ = [
    "DEFAULT_HAMMING_THRESHOLD",
    "DEFAULT_MIN_SEGMENT_SECONDS",
    "MAX_HAMMING_THRESHOLD",
    "MIN_REPEAT_GAP_S",
    "compute_incident_repeated_segments",
]
