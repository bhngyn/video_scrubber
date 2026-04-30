"""Cross-video scene-match suggestions via DINOv2 cosine similarity.

Match flow:
    1. Load every ``video_frame_embeddings`` row for the incident's videos
       (filtered to ``DEFAULT_ENCODER`` so bytes are comparable).
    2. Stack each video's embeddings into an ``(n, dim)`` ``float32`` matrix.
    3. For each unordered pair of videos in the incident, all-pairs cosine
       via ``mat_a @ mat_b.T``; embeddings are L2-normalized at write time
       (see ``video_explorer_common.vision.encoder``) so the dot product *is*
       the cosine similarity.
    4. Keep entries at or above ``threshold`` (cosine 0..1, higher = stronger).
    5. Collapse adjacent same-pair matches (within ``BAND_GAP_S``) into bands.
       The band-collapse logic is shared with the old phash service: it tracks
       a ``min`` value per band as "strongest match in the band", so we feed
       it ``1 - cos`` internally and convert back to ``similarity = 1 - dist``
       at the wire boundary.

Earlier versions of this service used 64-bit DCT phash + Hamming distance.
That's fast and storage-cheap but fails on different camera angles of the
same scene — exactly the cross-camera investigator use case. DINOv2
embeddings are robust to viewpoint, so this swap is what makes
multi-angle matching reliable. Phash is still used for cross-incident
reverse search (`/phash-search`) and exact-near-duplicate detection — it
just doesn't drive scene matching anymore.

Matching is brute-force in NumPy. At ~50 videos × 600 samples × 384 dims
that's ~30k vectors and ~1225 pair-matrices of (~600×600) cosine values —
sub-second via BLAS gemm on Apple Silicon. Skip FAISS / HNSW until we have
evidence we need it.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Video, VideoFrameEmbedding
from video_explorer_common.vision import DEFAULT_ENCODER, embedding_dim

from app.schemas.scene_match import (
    IncidentSceneMatches,
    SceneMatchGroup,
    SceneMatchPair,
)


# Default cosine threshold tuned for "same scene" on DINOv2 ViT-S/14. Above
# 0.95 you get tight near-duplicate matches; below 0.7 the false-positive
# rate climbs as semantically-similar but distinct shots sneak in. 0.85 is
# the balanced default; the slider exposes 0.5–1.0 so investigators can
# loosen for cross-angle matches or tighten for near-identical frames.
DEFAULT_COSINE_THRESHOLD = 0.85

# Sample adjacency tolerance (in seconds) for collapsing per-frame matches
# into bands. The vision sampler emits at the same positions as the phash
# sampler (motion-driven + every-10s floor), so two samples within
# ``BAND_GAP_S`` of each other are treated as the same band.
BAND_GAP_S = 2.0


@dataclass
class _Sample:
    video_id: str
    frame_number: int
    seconds: float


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
    dist: float,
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
    raw: list[tuple[int, int, int, float, int, float, float]],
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

    Input rows: ``(a_idx, b_idx, a_frame, a_seconds, b_frame, b_seconds, dist)``
    where ``dist`` is ``1 - cosine`` (so lower = stronger, like the old phash
    Hamming). Callers pre-sort by ``(a_seconds, b_seconds)`` so band insertion
    is stable across runs. Output ``SceneMatchPair`` records the wire-side
    ``similarity = 1 - dist``.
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
            similarity=max(0.0, min(1.0, 1.0 - float(b["distance"]))),
        )
        for b in bands
    ]


def _stack_blobs(blobs: list[bytes], dim: int) -> np.ndarray:
    """Stack a sequence of float32-LE byte blobs into an ``(N, dim)`` array.

    Embeddings produced by the worker / host worker are already L2-normalized
    and in float32 LE, so we copy them straight into the matrix. A row whose
    blob isn't exactly ``dim`` floats was written by a different encoder
    build — silently zero the row rather than corrupt the matrix; the
    ``encoder`` filter on the SELECT should keep these out, so this is
    belt-and-suspenders.
    """
    if not blobs:
        return np.zeros((0, dim), dtype=np.float32)
    out = np.empty((len(blobs), dim), dtype=np.float32)
    for i, b in enumerate(blobs):
        arr = np.frombuffer(b, dtype="<f4")
        if arr.size != dim:
            out[i] = 0.0
        else:
            out[i] = arr
    return out


async def compute_incident_scene_matches(
    session: AsyncSession,
    incident_id: str,
    *,
    threshold: float = DEFAULT_COSINE_THRESHOLD,
    encoder: str = DEFAULT_ENCODER,
) -> IncidentSceneMatches:
    """Compute all cross-video scene matches for one incident.

    Pairs of videos whose ``original_hash`` is identical are skipped — they're
    re-uploads of the same source file, not different angles, and they'd
    swamp the moments list with trivially-perfect matches (every floor sample
    pairs at similarity 1.0). Use the ``/duplicates`` endpoint for finding
    those.

    Embeddings are filtered by ``encoder`` because bytes are only comparable
    within a single encoder version. If the deployment ever swaps encoders
    mid-flight (e.g. ViT-S/14 → ViT-B/14), pre-encoder rows silently won't
    pair with post-encoder rows until the worker rebackfills.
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
        select(
            VideoFrameEmbedding.video_id,
            VideoFrameEmbedding.frame_number,
            VideoFrameEmbedding.seconds,
            VideoFrameEmbedding.embedding,
        )
        .where(VideoFrameEmbedding.video_id.in_(video_ids))
        .where(VideoFrameEmbedding.encoder == encoder)
        .order_by(
            VideoFrameEmbedding.video_id.asc(),
            VideoFrameEmbedding.seconds.asc(),
        )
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
        )
        for vid, frame, secs, _emb in rows
    ]
    blobs: list[bytes] = [bytes(emb) for _vid, _f, _s, emb in rows]
    by_video: dict[str, list[int]] = defaultdict(list)
    for i, s in enumerate(samples):
        by_video[s.video_id].append(i)

    dim = embedding_dim(encoder)
    full_mat = _stack_blobs(blobs, dim)

    # Clamp the threshold to the valid cosine range. Below 0 you'd be matching
    # anti-correlated vectors; above 1 nothing passes.
    cos_threshold = max(0.0, min(1.0, float(threshold)))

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
            mat_a = full_mat[idx_a]                 # (Na, dim)
            mat_b = full_mat[idx_b]                 # (Nb, dim)
            sim = mat_a @ mat_b.T                   # (Na, Nb) cosine
            mask = sim >= cos_threshold
            if not mask.any():
                continue
            ai_pos, bi_pos = np.nonzero(mask)
            raw: list[tuple[int, int, int, float, int, float, float]] = []
            for pa, pb in zip(ai_pos.tolist(), bi_pos.tolist()):
                sa = samples[idx_a[pa]]
                sb = samples[idx_b[pb]]
                # ``1 - cosine`` so the band-collapse min() picks the
                # strongest match in the band, mirroring the old Hamming path.
                raw.append((
                    pa, pb,
                    sa.frame_number, sa.seconds,
                    sb.frame_number, sb.seconds,
                    float(1.0 - sim[pa, pb]),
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
        threshold=cos_threshold,
        total_pairs=total_pairs,
        groups=groups,
    )


__all__ = [
    "DEFAULT_COSINE_THRESHOLD",
    "compute_incident_scene_matches",
]
