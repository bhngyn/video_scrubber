from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Incident
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.repeated_segments import IncidentRepeatedSegments
from app.services.repeated_segments import (
    DEFAULT_HAMMING_THRESHOLD,
    DEFAULT_MIN_SEGMENT_SECONDS,
    MAX_HAMMING_THRESHOLD,
    compute_incident_repeated_segments,
)


router = APIRouter(tags=["repeated-segments"])
log = get_logger("backend.repeated_segments")


@router.get(
    "/incidents/{incident_id}/repeated-segments",
    response_model=IncidentRepeatedSegments,
)
async def get_incident_repeated_segments(
    incident_id: str,
    threshold: int = Query(
        DEFAULT_HAMMING_THRESHOLD,
        ge=0,
        le=MAX_HAMMING_THRESHOLD,
        description=(
            "Maximum 64-bit pHash Hamming distance for a per-sample pair to "
            "count as a match. Lower = stricter. 0 is byte-identical phash; "
            "the default 8 captures literal repeats while filtering noise."
        ),
    ),
    min_segment_seconds: float = Query(
        DEFAULT_MIN_SEGMENT_SECONDS,
        ge=0.0,
        le=600.0,
        description=(
            "Minimum band duration (in seconds) on either side. Bands shorter "
            "than this are dropped as single-sample noise."
        ),
    ),
    session: AsyncSession = Depends(async_session),
) -> IncidentRepeatedSegments:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return await compute_incident_repeated_segments(
        session,
        incident_id,
        threshold=threshold,
        min_segment_seconds=min_segment_seconds,
    )
