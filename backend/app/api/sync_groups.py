from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from video_explorer_common.db.models import Incident, SyncGroup, SyncMember, Video
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.sync_group import (
    SyncGroupCreate,
    SyncGroupRead,
    SyncGroupUpdate,
    SyncMemberCreate,
    SyncMemberRead,
    SyncMemberUpdate,
)

router = APIRouter(tags=["sync"])
log = get_logger("backend.sync")


def _to_read(group: SyncGroup) -> SyncGroupRead:
    return SyncGroupRead(
        id=group.id,
        incident_id=group.incident_id,
        name=group.name,
        created_at=group.created_at,
        members=[
            SyncMemberRead(
                id=m.id,
                sync_group_id=m.sync_group_id,
                video_id=m.video_id,
                offset_frames=m.offset_frames,
            )
            for m in group.members
        ],
    )


@router.get("/incidents/{incident_id}/sync-groups", response_model=list[SyncGroupRead])
async def list_groups(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> list[SyncGroupRead]:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    res = await session.execute(
        select(SyncGroup)
        .where(SyncGroup.incident_id == incident_id)
        .order_by(SyncGroup.created_at.asc())
        .options(selectinload(SyncGroup.members))
    )
    return [_to_read(g) for g in res.scalars().all()]


@router.post(
    "/incidents/{incident_id}/sync-groups",
    response_model=SyncGroupRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_group(
    incident_id: str,
    payload: SyncGroupCreate,
    session: AsyncSession = Depends(async_session),
) -> SyncGroupRead:
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    # Validate every member video exists and belongs to this incident.
    for m in payload.members:
        video = await session.get(Video, m.video_id)
        if video is None:
            raise HTTPException(status_code=400, detail=f"Video not found: {m.video_id}")
        if video.incident_id != incident_id:
            raise HTTPException(
                status_code=400,
                detail=f"Video {m.video_id} belongs to a different incident",
            )

    group = SyncGroup(incident_id=incident_id, name=payload.name.strip())
    session.add(group)
    await session.flush()
    for m in payload.members:
        session.add(
            SyncMember(
                sync_group_id=group.id,
                video_id=m.video_id,
                offset_frames=m.offset_frames,
            )
        )
    await session.commit()

    res = await session.execute(
        select(SyncGroup).where(SyncGroup.id == group.id).options(selectinload(SyncGroup.members))
    )
    fresh = res.scalar_one()
    log.info("sync_group_created", group_id=group.id, members=len(payload.members))
    return _to_read(fresh)


@router.get("/sync-groups/{group_id}", response_model=SyncGroupRead)
async def get_group(
    group_id: str, session: AsyncSession = Depends(async_session)
) -> SyncGroupRead:
    res = await session.execute(
        select(SyncGroup).where(SyncGroup.id == group_id).options(selectinload(SyncGroup.members))
    )
    group = res.scalar_one_or_none()
    if group is None:
        raise HTTPException(status_code=404, detail="Sync group not found")
    return _to_read(group)


@router.patch("/sync-groups/{group_id}", response_model=SyncGroupRead)
async def update_group(
    group_id: str,
    payload: SyncGroupUpdate,
    session: AsyncSession = Depends(async_session),
) -> SyncGroupRead:
    group = await session.get(SyncGroup, group_id)
    if group is None:
        raise HTTPException(status_code=404, detail="Sync group not found")
    if payload.name is not None:
        group.name = payload.name.strip()
    await session.commit()
    res = await session.execute(
        select(SyncGroup).where(SyncGroup.id == group_id).options(selectinload(SyncGroup.members))
    )
    return _to_read(res.scalar_one())


@router.delete("/sync-groups/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_group(
    group_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    group = await session.get(SyncGroup, group_id)
    if group is None:
        raise HTTPException(status_code=404, detail="Sync group not found")
    await session.delete(group)
    await session.commit()
    log.info("sync_group_deleted", group_id=group_id)


@router.post(
    "/sync-groups/{group_id}/members",
    response_model=SyncMemberRead,
    status_code=status.HTTP_201_CREATED,
)
async def add_member(
    group_id: str,
    payload: SyncMemberCreate,
    session: AsyncSession = Depends(async_session),
) -> SyncMemberRead:
    group = await session.get(SyncGroup, group_id)
    if group is None:
        raise HTTPException(status_code=404, detail="Sync group not found")
    video = await session.get(Video, payload.video_id)
    if video is None:
        raise HTTPException(status_code=400, detail="Video not found")
    if video.incident_id != group.incident_id:
        raise HTTPException(status_code=400, detail="Video belongs to a different incident")
    member = SyncMember(
        sync_group_id=group.id,
        video_id=payload.video_id,
        offset_frames=payload.offset_frames,
    )
    session.add(member)
    await session.commit()
    await session.refresh(member)
    return SyncMemberRead.model_validate(member)


@router.patch("/sync-members/{member_id}", response_model=SyncMemberRead)
async def update_member(
    member_id: str,
    payload: SyncMemberUpdate,
    session: AsyncSession = Depends(async_session),
) -> SyncMemberRead:
    member = await session.get(SyncMember, member_id)
    if member is None:
        raise HTTPException(status_code=404, detail="Sync member not found")
    if payload.offset_frames is not None:
        member.offset_frames = payload.offset_frames
    await session.commit()
    await session.refresh(member)
    return SyncMemberRead.model_validate(member)


@router.delete("/sync-members/{member_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_member(
    member_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    member = await session.get(SyncMember, member_id)
    if member is None:
        raise HTTPException(status_code=404, detail="Sync member not found")
    await session.delete(member)
    await session.commit()
