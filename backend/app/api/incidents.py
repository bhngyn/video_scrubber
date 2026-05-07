from __future__ import annotations

import shutil

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Incident, Video
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger
from video_explorer_common.storage import incident_dir, originals_dir

from app.schemas.incident import (
    IncidentCreate,
    IncidentRead,
    IncidentSummary,
    IncidentUpdate,
)

router = APIRouter(prefix="/incidents", tags=["incidents"])
log = get_logger("backend.incidents")


@router.get("", response_model=list[IncidentSummary])
async def list_incidents(session: AsyncSession = Depends(async_session)) -> list[IncidentSummary]:
    # Single query joining a count of videos per incident.
    video_count_subq = (
        select(Video.incident_id, func.count().label("video_count"))
        .group_by(Video.incident_id)
        .subquery()
    )
    stmt = (
        select(Incident, func.coalesce(video_count_subq.c.video_count, 0))
        .outerjoin(video_count_subq, Incident.id == video_count_subq.c.incident_id)
        .order_by(Incident.created_at.desc())
    )
    rows = (await session.execute(stmt)).all()
    return [
        IncidentSummary(
            id=incident.id,
            name=incident.name,
            case_number=incident.case_number,
            investigator=incident.investigator,
            notes=incident.notes,
            created_at=incident.created_at,
            video_count=int(count),
        )
        for incident, count in rows
    ]


@router.post("", response_model=IncidentRead, status_code=status.HTTP_201_CREATED)
async def create_incident(
    payload: IncidentCreate, session: AsyncSession = Depends(async_session)
) -> IncidentRead:
    incident = Incident(
        name=payload.name.strip(),
        case_number=payload.case_number.strip(),
        investigator=payload.investigator.strip(),
        notes=payload.notes,
    )
    session.add(incident)
    await session.commit()
    await session.refresh(incident)
    log.info("incident_created", incident_id=incident.id, name=incident.name)
    return IncidentRead.model_validate(incident)


@router.get("/{incident_id}", response_model=IncidentRead)
async def get_incident(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> IncidentRead:
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return IncidentRead.model_validate(incident)


@router.patch("/{incident_id}", response_model=IncidentRead)
async def update_incident(
    incident_id: str,
    payload: IncidentUpdate,
    session: AsyncSession = Depends(async_session),
) -> IncidentRead:
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    data = payload.model_dump(exclude_unset=True)
    if "name" in data and data["name"] is not None:
        incident.name = data["name"].strip()
    if "case_number" in data and data["case_number"] is not None:
        incident.case_number = data["case_number"].strip()
    if "investigator" in data and data["investigator"] is not None:
        incident.investigator = data["investigator"].strip()
    if "notes" in data and data["notes"] is not None:
        incident.notes = data["notes"]

    await session.commit()
    await session.refresh(incident)
    log.info("incident_updated", incident_id=incident.id, fields=list(data.keys()))
    return IncidentRead.model_validate(incident)


@router.delete("/{incident_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_incident(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    await session.delete(incident)
    await session.commit()

    # Clean up the on-disk layout: originals (separate top-level tree) +
    # derived (under the incident dir). CLAUDE.md says originals are evidence
    # — but a deleted incident is an explicit user action removing them. We
    # only nuke the well-defined per-incident subtrees, never the parents.
    derived_target = incident_dir(incident_id)
    if derived_target.exists():
        try:
            shutil.rmtree(derived_target)
        except OSError as exc:
            log.warning("incident_dir_cleanup_failed", incident_id=incident_id, error=str(exc))
    originals_target = originals_dir(incident_id)
    if originals_target.exists():
        try:
            shutil.rmtree(originals_target)
        except OSError as exc:
            log.warning("originals_dir_cleanup_failed", incident_id=incident_id, error=str(exc))

    log.info("incident_deleted", incident_id=incident_id)
