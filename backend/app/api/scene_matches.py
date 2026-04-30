from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Incident
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.scene_match import IncidentSceneMatches
from app.services.scene_matches import (
    DEFAULT_COSINE_THRESHOLD,
    compute_incident_scene_matches,
)


router = APIRouter(tags=["scene-matches"])
log = get_logger("backend.scene_matches")


@router.get(
    "/incidents/{incident_id}/scene-matches",
    response_model=IncidentSceneMatches,
)
async def get_incident_scene_matches(
    incident_id: str,
    threshold: float = Query(
        DEFAULT_COSINE_THRESHOLD,
        ge=0.0,
        le=1.0,
        description=(
            "Minimum cosine similarity (0.0–1.0) for a frame pair to count "
            "as a match. Higher = stronger required similarity."
        ),
    ),
    session: AsyncSession = Depends(async_session),
) -> IncidentSceneMatches:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return await compute_incident_scene_matches(
        session, incident_id, threshold=threshold
    )
