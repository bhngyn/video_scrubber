"""Cross-incident perceptual-hash reverse search.

Two entry points:

  * ``GET /api/phash-search?phash=<signed_int64>&...`` — explicit query
    by hash value. Used when the caller already has a phash from elsewhere
    (e.g. derived from a stored ``video_phashes`` row).
  * ``GET /api/videos/{video_id}/phash-at?frame=<n>`` — convenience
    lookup that returns the stored phash at (or near) that frame, so the
    UI can pipe it into ``/phash-search`` without doing the math itself.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Video, VideoPhash
from video_explorer_common.db.session import async_session

from app.schemas.phash_search import PhashSearchResults
from app.services.reverse_phash import (
    DEFAULT_REVERSE_THRESHOLD,
    DEFAULT_TOP_K,
    MAX_TOP_K,
    search_phash_global,
)


router = APIRouter(tags=["phash-search"])


@router.get("/phash-search", response_model=PhashSearchResults)
async def phash_search(
    phash: int = Query(
        ...,
        description=(
            "Signed 64-bit perceptual hash to search for. Pass the value "
            "verbatim from /videos/{id}/phash-at or another stored hash."
        ),
    ),
    threshold: int = Query(
        DEFAULT_REVERSE_THRESHOLD,
        ge=0,
        le=64,
        description="Max Hamming distance (0–64) for a match.",
    ),
    top_k: int = Query(
        DEFAULT_TOP_K,
        ge=1,
        le=MAX_TOP_K,
        description=f"Cap on returned matches (max {MAX_TOP_K}).",
    ),
    exclude_video: str | None = Query(
        None,
        description=(
            "Skip hashes from this video — pass the source video ID for "
            "'find this frame elsewhere' so you don't see yourself first."
        ),
    ),
    session: AsyncSession = Depends(async_session),
) -> PhashSearchResults:
    return await search_phash_global(
        session,
        query_signed=phash,
        threshold=threshold,
        top_k=top_k,
        exclude_video_id=exclude_video,
    )


@router.get("/videos/{video_id}/phash-at")
async def get_phash_at_frame(
    video_id: str,
    frame: int = Query(..., ge=0, description="Source frame number to look up."),
    session: AsyncSession = Depends(async_session),
) -> dict:
    """Return the nearest stored ``video_phashes`` row to ``frame``.

    The phash sampler emits at sparse, motion-driven frame indices (see
    ``worker/app/jobs/phash_job.py``), so an exact-frame match is rare.
    We return the closest sample by absolute frame distance plus the gap
    so the UI can show "matched at frame N (Δ M)" honesty.

    404 when the video is unknown or has no phashes yet (``vision``-style
    "not yet processed" state).
    """
    if (await session.get(Video, video_id)) is None:
        raise HTTPException(status_code=404, detail="Video not found")
    res = await session.execute(
        select(VideoPhash.frame_number, VideoPhash.seconds, VideoPhash.phash)
        .where(VideoPhash.video_id == video_id)
        .order_by(VideoPhash.frame_number.asc())
    )
    rows = res.all()
    if not rows:
        raise HTTPException(
            status_code=404,
            detail="No phashes available for this video yet",
        )
    # Linear scan: phash sampling caps at 600 rows per video; binary search
    # would be a micro-optimisation that buys nothing.
    best = min(rows, key=lambda r: abs(int(r[0]) - frame))
    return {
        "video_id": video_id,
        "frame_number": int(best[0]),
        "seconds": float(best[1]),
        "phash": int(best[2]),
        "queried_frame": frame,
        "frame_delta": abs(int(best[0]) - frame),
    }
