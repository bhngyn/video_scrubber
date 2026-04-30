"""Audio cross-correlation sync API.

Surfaces the audio-sync candidates computed in
``app/services/audio_sync.py`` as a single endpoint the SyncReview
page polls when the user clicks "Suggest from audio". Cheap to recompute
on demand (sub-second on v1-scale incidents) so we don't precompute or
cache server-side; the frontend's TanStack staleTime is enough.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Incident
from video_explorer_common.db.session import async_session

from app.services.audio_sync import (
    DEFAULT_PEAK_THRESHOLD,
    compute_incident_audio_sync,
)


router = APIRouter(tags=["audio-sync"])


@router.get("/incidents/{incident_id}/audio-sync-candidates")
async def get_audio_sync_candidates(
    incident_id: str,
    threshold: float = Query(
        DEFAULT_PEAK_THRESHOLD,
        ge=0.0,
        le=1.0,
        description="Min normalized correlation peak for a candidate.",
    ),
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return await compute_incident_audio_sync(
        session, incident_id, threshold=threshold
    )
