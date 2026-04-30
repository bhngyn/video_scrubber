"""Cross-incident reverse search over every stored ``video_phashes`` row.

Brute-force XOR + popcount over a uint64 NumPy array. Sub-second well past
the v1 scale (50 incidents × 50 videos × 600 hashes ≈ 1.5M XORs,
microseconds in NumPy). Defer a BK-tree or LSH index until the brute-force
is shown insufficient.

Note that the cross-camera *scene-match* service moved from phash to DINOv2
cosine; this endpoint stayed on phash because the input here is a single
hash uploaded by the user (e.g. from an external image), not a pair of
videos to compare. Phash is the right tool for "is this exact frame
anywhere in the library?", which is what this endpoint answers.

Empty library / nothing-found cases return an empty ``hits`` list — never
404. Callers distinguish "we searched and found nothing" from "we couldn't
search at all" via the ``total_hashes_scanned`` field.
"""
from __future__ import annotations

import time

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import (
    Incident,
    Video,
    VideoPhash,
    phash_to_unsigned64,
)

from app.schemas.phash_search import PhashSearchHit, PhashSearchResults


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


# Default rank cutoff. Tuned to the same imagehash.phash @ 64-bit shape as
# scene_matches: ≤10 is "high-confidence near-duplicate", 14 picks up loose
# semantic matches, above that you're mostly reading noise.
DEFAULT_REVERSE_THRESHOLD = 14

# Cap on the number of returned matches per query. The UI is a ranked list;
# more than this is rarely actionable.
DEFAULT_TOP_K = 50

# Hard ceiling — the API enforces this because an unbounded top_k could
# return a huge payload on a small library where most hashes happen to fall
# under threshold (e.g. a single-camera incident with very static footage).
MAX_TOP_K = 200


async def search_phash_global(
    session: AsyncSession,
    *,
    query_signed: int,
    threshold: int = DEFAULT_REVERSE_THRESHOLD,
    top_k: int = DEFAULT_TOP_K,
    exclude_video_id: str | None = None,
) -> PhashSearchResults:
    """Find the top-K hashes whose Hamming distance to ``query_signed`` ≤ threshold.

    Args:
        session: open async session.
        query_signed: the query phash as the *signed* int64 stored on disk.
        threshold: max Hamming distance to count as a hit (0–64).
        top_k: cap on returned hits (capped at ``MAX_TOP_K`` server-side).
        exclude_video_id: when set, exclude all hashes from this video — used
            so "find this frame elsewhere" doesn't surface the source video
            itself as the top hit.
    """
    started = time.monotonic()
    threshold = max(0, min(64, int(threshold)))
    top_k = max(1, min(MAX_TOP_K, int(top_k)))

    stmt = select(
        VideoPhash.video_id,
        VideoPhash.frame_number,
        VideoPhash.seconds,
        VideoPhash.phash,
        Video.incident_id,
        Video.original_filename,
        Incident.name,
    ).join(Video, Video.id == VideoPhash.video_id).join(
        Incident, Incident.id == Video.incident_id
    )
    if exclude_video_id:
        stmt = stmt.where(VideoPhash.video_id != exclude_video_id)

    res = await session.execute(stmt)
    rows = res.all()
    if not rows:
        return PhashSearchResults(
            threshold=threshold,
            total_hashes_scanned=0,
            elapsed_ms=int((time.monotonic() - started) * 1000),
            hits=[],
        )

    # Vectorise: build parallel arrays so popcount runs on one contiguous
    # uint64 buffer. Per-row Python attribute access in the hit-build loop
    # below is fine — it only runs for rows that survive the threshold cut.
    hashes_u64 = np.fromiter(
        (phash_to_unsigned64(int(r[3])) for r in rows),
        dtype=np.uint64,
        count=len(rows),
    )
    query_u64 = np.uint64(phash_to_unsigned64(int(query_signed)))
    dist = _popcount64(np.bitwise_xor(hashes_u64, query_u64))

    mask = dist <= threshold
    if not mask.any():
        return PhashSearchResults(
            threshold=threshold,
            total_hashes_scanned=len(rows),
            elapsed_ms=int((time.monotonic() - started) * 1000),
            hits=[],
        )

    # Take the top-K *under* the threshold. argpartition is O(N), then a
    # small in-place sort of the survivors gives a ranked list.
    survivor_idx = np.flatnonzero(mask)
    survivor_dist = dist[survivor_idx]
    if survivor_idx.size > top_k:
        # Partition by distance ascending; keep the top_k smallest.
        part = np.argpartition(survivor_dist, top_k - 1)[:top_k]
        survivor_idx = survivor_idx[part]
        survivor_dist = survivor_dist[part]
    order = np.argsort(survivor_dist, kind="stable")
    ranked_idx = survivor_idx[order]
    ranked_dist = survivor_dist[order]

    hits: list[PhashSearchHit] = []
    for i, d in zip(ranked_idx.tolist(), ranked_dist.tolist()):
        r = rows[i]
        hits.append(
            PhashSearchHit(
                incident_id=str(r[4]),
                incident_name=str(r[6]),
                video_id=str(r[0]),
                original_filename=str(r[5]),
                frame_number=int(r[1]),
                seconds=float(r[2]),
                distance=int(d),
            )
        )

    return PhashSearchResults(
        threshold=threshold,
        total_hashes_scanned=len(rows),
        elapsed_ms=int((time.monotonic() - started) * 1000),
        hits=hits,
    )


__all__ = [
    "DEFAULT_REVERSE_THRESHOLD",
    "DEFAULT_TOP_K",
    "MAX_TOP_K",
    "search_phash_global",
]
