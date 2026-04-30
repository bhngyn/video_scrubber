from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Incident, Video
from video_explorer_common.db.session import async_session

from app.schemas.duplicates import DuplicateOfInfo, IncidentDuplicates
from app.services.duplicates import find_incident_duplicates


router = APIRouter(tags=["duplicates"])


@router.get(
    "/incidents/{incident_id}/duplicates",
    response_model=IncidentDuplicates,
)
async def get_incident_duplicates(
    incident_id: str,
    session: AsyncSession = Depends(async_session),
) -> IncidentDuplicates:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return await find_incident_duplicates(session, incident_id)


@router.get(
    "/videos/{video_id}/duplicate-of",
    response_model=DuplicateOfInfo,
)
async def get_duplicate_of(
    video_id: str,
    session: AsyncSession = Depends(async_session),
) -> DuplicateOfInfo:
    """Resolve the canonical original this video flags as a duplicate of."""
    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")
    if not video.duplicate_of_video_id:
        raise HTTPException(status_code=404, detail="Not flagged as a duplicate")
    res = await session.execute(
        select(
            Video.id,
            Video.incident_id,
            Video.original_filename,
            Incident.name,
        )
        .join(Incident, Incident.id == Video.incident_id)
        .where(Video.id == video.duplicate_of_video_id)
    )
    row = res.first()
    if row is None:
        # The pointed-at video was deleted (FK is SET NULL on delete, but a
        # concurrent delete during this read can leave a stale view). Treat as
        # "no longer a duplicate" — frontend hides the chip.
        raise HTTPException(status_code=404, detail="Original no longer exists")
    return DuplicateOfInfo(
        video_id=row.id,
        incident_id=row.incident_id,
        incident_name=row.name,
        original_filename=row.original_filename,
    )
