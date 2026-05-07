from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Marker, MarkerCategory, MarkerKind, Video
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.marker import MarkerCreate, MarkerRead, MarkerUpdate

router = APIRouter(tags=["markers"])
log = get_logger("backend.markers")


async def _assert_category_exists(session: AsyncSession, slug: str) -> None:
    """Raise 422 if ``slug`` is not a known MarkerCategory.slug.

    The DB now enforces this via FK (migration 0011) but validating here
    gives investigators a clear actionable error instead of an opaque IntegrityError.
    """
    res = await session.execute(
        select(MarkerCategory.slug).where(MarkerCategory.slug == slug)
    )
    if res.scalar_one_or_none() is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Unknown marker category: {slug!r}",
        )


@router.get("/videos/{video_id}/markers", response_model=list[MarkerRead])
async def list_markers(
    video_id: str, session: AsyncSession = Depends(async_session)
) -> list[MarkerRead]:
    if (await session.get(Video, video_id)) is None:
        raise HTTPException(status_code=404, detail="Video not found")
    res = await session.execute(
        select(Marker).where(Marker.video_id == video_id).order_by(Marker.start_frame.asc())
    )
    return [MarkerRead.model_validate(m) for m in res.scalars().all()]


@router.post(
    "/videos/{video_id}/markers",
    response_model=MarkerRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_marker(
    video_id: str,
    payload: MarkerCreate,
    session: AsyncSession = Depends(async_session),
) -> MarkerRead:
    if (await session.get(Video, video_id)) is None:
        raise HTTPException(status_code=404, detail="Video not found")
    if payload.kind == "segment":
        if payload.end_frame is None or payload.end_seconds is None:
            raise HTTPException(status_code=400, detail="segment requires end_frame and end_seconds")
        if payload.end_frame < payload.start_frame:
            raise HTTPException(status_code=400, detail="end_frame < start_frame")
    await _assert_category_exists(session, payload.category)

    marker = Marker(
        video_id=video_id,
        kind=MarkerKind(payload.kind),
        start_frame=payload.start_frame,
        start_seconds=payload.start_seconds,
        end_frame=payload.end_frame,
        end_seconds=payload.end_seconds,
        label=payload.label.strip(),
        description=payload.description,
        category=payload.category,
        color=payload.color,
        created_by=payload.created_by.strip(),
    )
    session.add(marker)
    await session.commit()
    await session.refresh(marker)
    log.info("marker_created", marker_id=marker.id, video_id=video_id, kind=marker.kind.value)
    return MarkerRead.model_validate(marker)


@router.patch("/markers/{marker_id}", response_model=MarkerRead)
async def update_marker(
    marker_id: str,
    payload: MarkerUpdate,
    session: AsyncSession = Depends(async_session),
) -> MarkerRead:
    marker = await session.get(Marker, marker_id)
    if marker is None:
        raise HTTPException(status_code=404, detail="Marker not found")

    data = payload.model_dump(exclude_unset=True)
    if "category" in data and data["category"] is not None:
        await _assert_category_exists(session, data["category"])
    for field in (
        "start_frame",
        "start_seconds",
        "end_frame",
        "end_seconds",
        "label",
        "description",
        "category",
        "color",
    ):
        if field in data and data[field] is not None:
            setattr(marker, field, data[field])

    # Validate segment invariants if it's a segment.
    if marker.kind == MarkerKind.segment and marker.end_frame is not None:
        if marker.end_frame < marker.start_frame:
            raise HTTPException(status_code=400, detail="end_frame < start_frame")

    await session.commit()
    await session.refresh(marker)
    log.info("marker_updated", marker_id=marker_id, fields=list(data.keys()))
    return MarkerRead.model_validate(marker)


@router.delete("/markers/{marker_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_marker(
    marker_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    marker = await session.get(Marker, marker_id)
    if marker is None:
        raise HTTPException(status_code=404, detail="Marker not found")
    await session.delete(marker)
    await session.commit()
    log.info("marker_deleted", marker_id=marker_id)
