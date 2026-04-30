from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Incident
from video_explorer_common.db.session import async_session

from app.schemas.duplicates import IncidentDuplicates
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
