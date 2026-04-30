from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from video_explorer_common.db.models import (
    Assembly,
    AssemblySegment,
    Incident,
    Marker,
    MarkerKind,
    Video,
)
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

from app.schemas.assembly import (
    AssemblyCreate,
    AssemblyRead,
    AssemblySegmentCreate,
    AssemblySegmentFromMarker,
    AssemblySegmentRead,
    AssemblySegmentUpdate,
    AssemblyUpdate,
)

router = APIRouter(tags=["assembly"])
log = get_logger("backend.assembly")


# ---------------------------------------------------------------------------
# Mappers
# ---------------------------------------------------------------------------


def _segment_to_read(seg: AssemblySegment) -> AssemblySegmentRead:
    return AssemblySegmentRead.model_validate(seg)


def _to_read(asm: Assembly) -> AssemblyRead:
    return AssemblyRead(
        id=asm.id,
        incident_id=asm.incident_id,
        name=asm.name,
        frame_rate=asm.frame_rate,
        ntsc=asm.ntsc,
        created_at=asm.created_at,
        segments=[_segment_to_read(s) for s in asm.segments],
    )


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------


async def _load_segment_with_assembly(
    session: AsyncSession, segment_id: str
) -> tuple[AssemblySegment, Assembly]:
    seg = await session.get(AssemblySegment, segment_id)
    if seg is None:
        raise HTTPException(status_code=404, detail="Segment not found")
    asm = await session.get(Assembly, seg.assembly_id)
    assert asm is not None
    return seg, asm


async def _ensure_video_in_incident(
    session: AsyncSession, video_id: str, incident_id: str
) -> Video:
    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=400, detail="Video not found")
    if video.incident_id != incident_id:
        raise HTTPException(
            status_code=400, detail="Video belongs to a different incident"
        )
    return video


def _validate_source_bounds(
    *,
    source_in_frame: int,
    source_out_frame: int,
    video: Video,
) -> None:
    if source_in_frame < 0:
        raise HTTPException(status_code=400, detail="source_in_frame must be >= 0")
    if source_out_frame <= source_in_frame:
        raise HTTPException(
            status_code=400, detail="source_out_frame must be > source_in_frame"
        )
    fc = video.frame_count
    if fc is not None and source_out_frame > fc:
        raise HTTPException(
            status_code=400,
            detail=f"source_out_frame ({source_out_frame}) exceeds video length ({fc})",
        )


async def _check_no_overlap(
    session: AsyncSession,
    *,
    assembly_id: str,
    track_index: int,
    sequence_start_frame: int,
    duration: int,
    exclude_segment_id: str | None = None,
) -> None:
    """Reject if the proposed [start, start+duration) overlaps another clip on
    the same track (excluding the segment being edited, if any)."""
    end = sequence_start_frame + duration
    res = await session.execute(
        select(AssemblySegment).where(
            AssemblySegment.assembly_id == assembly_id,
            AssemblySegment.track_index == track_index,
        )
    )
    for other in res.scalars().all():
        if exclude_segment_id is not None and other.id == exclude_segment_id:
            continue
        other_dur = other.source_out_frame - other.source_in_frame
        other_end = other.sequence_start_frame + other_dur
        if sequence_start_frame < other_end and end > other.sequence_start_frame:
            raise HTTPException(
                status_code=409,
                detail="Cannot overlap on the same track. Move to a different track or trim.",
            )


# ---------------------------------------------------------------------------
# Assembly CRUD
# ---------------------------------------------------------------------------


@router.get("/incidents/{incident_id}/assemblies", response_model=list[AssemblyRead])
async def list_assemblies(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> list[AssemblyRead]:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    res = await session.execute(
        select(Assembly)
        .where(Assembly.incident_id == incident_id)
        .order_by(Assembly.created_at.asc())
        .options(selectinload(Assembly.segments))
    )
    return [_to_read(a) for a in res.scalars().all()]


@router.post(
    "/incidents/{incident_id}/assemblies",
    response_model=AssemblyRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_assembly(
    incident_id: str,
    payload: AssemblyCreate,
    session: AsyncSession = Depends(async_session),
) -> AssemblyRead:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    frame_rate = payload.frame_rate
    if frame_rate is None:
        # Default to the first video's fps in this incident, or 24.
        first_video = await session.execute(
            select(Video)
            .where(Video.incident_id == incident_id)
            .order_by(Video.created_at.asc())
            .limit(1)
        )
        v = first_video.scalar_one_or_none()
        frame_rate = (v.fps if v and v.fps else 24.0) or 24.0

    asm = Assembly(
        incident_id=incident_id,
        name=payload.name.strip(),
        frame_rate=frame_rate,
        ntsc=payload.ntsc,
    )
    session.add(asm)
    await session.commit()

    res = await session.execute(
        select(Assembly).where(Assembly.id == asm.id).options(selectinload(Assembly.segments))
    )
    fresh = res.scalar_one()
    log.info("assembly_created", assembly_id=asm.id, incident_id=incident_id)
    return _to_read(fresh)


@router.get("/assemblies/{assembly_id}", response_model=AssemblyRead)
async def get_assembly(
    assembly_id: str, session: AsyncSession = Depends(async_session)
) -> AssemblyRead:
    res = await session.execute(
        select(Assembly)
        .where(Assembly.id == assembly_id)
        .options(selectinload(Assembly.segments))
    )
    asm = res.scalar_one_or_none()
    if asm is None:
        raise HTTPException(status_code=404, detail="Assembly not found")
    return _to_read(asm)


@router.patch("/assemblies/{assembly_id}", response_model=AssemblyRead)
async def update_assembly(
    assembly_id: str,
    payload: AssemblyUpdate,
    session: AsyncSession = Depends(async_session),
) -> AssemblyRead:
    asm = await session.get(Assembly, assembly_id)
    if asm is None:
        raise HTTPException(status_code=404, detail="Assembly not found")
    if payload.name is not None:
        asm.name = payload.name.strip()
    if payload.frame_rate is not None:
        if payload.frame_rate <= 0:
            raise HTTPException(status_code=400, detail="frame_rate must be > 0")
        asm.frame_rate = payload.frame_rate
    if payload.ntsc is not None:
        asm.ntsc = payload.ntsc
    await session.commit()
    res = await session.execute(
        select(Assembly)
        .where(Assembly.id == assembly_id)
        .options(selectinload(Assembly.segments))
    )
    return _to_read(res.scalar_one())


@router.delete("/assemblies/{assembly_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_assembly(
    assembly_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    asm = await session.get(Assembly, assembly_id)
    if asm is None:
        raise HTTPException(status_code=404, detail="Assembly not found")
    await session.delete(asm)
    await session.commit()
    log.info("assembly_deleted", assembly_id=assembly_id)


# ---------------------------------------------------------------------------
# Segment CRUD
# ---------------------------------------------------------------------------


@router.post(
    "/assemblies/{assembly_id}/segments",
    response_model=AssemblySegmentRead,
    status_code=status.HTTP_201_CREATED,
)
async def add_segment(
    assembly_id: str,
    payload: AssemblySegmentCreate,
    session: AsyncSession = Depends(async_session),
) -> AssemblySegmentRead:
    asm = await session.get(Assembly, assembly_id)
    if asm is None:
        raise HTTPException(status_code=404, detail="Assembly not found")
    video = await _ensure_video_in_incident(session, payload.video_id, asm.incident_id)
    _validate_source_bounds(
        source_in_frame=payload.source_in_frame,
        source_out_frame=payload.source_out_frame,
        video=video,
    )
    duration = payload.source_out_frame - payload.source_in_frame
    await _check_no_overlap(
        session,
        assembly_id=assembly_id,
        track_index=payload.track_index,
        sequence_start_frame=payload.sequence_start_frame,
        duration=duration,
    )
    seg = AssemblySegment(
        assembly_id=assembly_id,
        video_id=payload.video_id,
        source_in_frame=payload.source_in_frame,
        source_out_frame=payload.source_out_frame,
        track_index=payload.track_index,
        sequence_start_frame=payload.sequence_start_frame,
        label=payload.label,
    )
    session.add(seg)
    await session.commit()
    await session.refresh(seg)
    log.info("assembly_segment_added", assembly_id=assembly_id, segment_id=seg.id)
    return _segment_to_read(seg)


@router.post(
    "/assemblies/{assembly_id}/segments/from-marker",
    response_model=AssemblySegmentRead,
    status_code=status.HTTP_201_CREATED,
)
async def add_segment_from_marker(
    assembly_id: str,
    payload: AssemblySegmentFromMarker,
    session: AsyncSession = Depends(async_session),
) -> AssemblySegmentRead:
    asm = await session.get(Assembly, assembly_id)
    if asm is None:
        raise HTTPException(status_code=404, detail="Assembly not found")
    marker = await session.get(Marker, payload.marker_id)
    if marker is None:
        raise HTTPException(status_code=404, detail="Marker not found")
    if marker.kind != MarkerKind.segment or marker.end_frame is None:
        raise HTTPException(
            status_code=400,
            detail="Only segment markers can be promoted to assembly clips.",
        )
    video = await _ensure_video_in_incident(session, marker.video_id, asm.incident_id)
    duration = marker.end_frame - marker.start_frame
    if duration <= 0:
        raise HTTPException(status_code=400, detail="Marker has zero or negative duration")
    await _check_no_overlap(
        session,
        assembly_id=assembly_id,
        track_index=payload.track_index,
        sequence_start_frame=payload.sequence_start_frame,
        duration=duration,
    )
    label = payload.label if payload.label is not None else marker.label
    seg = AssemblySegment(
        assembly_id=assembly_id,
        video_id=marker.video_id,
        source_in_frame=marker.start_frame,
        source_out_frame=marker.end_frame,
        track_index=payload.track_index,
        sequence_start_frame=payload.sequence_start_frame,
        label=label,
    )
    session.add(seg)
    await session.commit()
    await session.refresh(seg)
    log.info(
        "assembly_segment_from_marker",
        assembly_id=assembly_id,
        segment_id=seg.id,
        marker_id=marker.id,
    )
    # Avoid unused-variable warning; video was validated above.
    _ = video
    return _segment_to_read(seg)


@router.patch("/assembly-segments/{segment_id}", response_model=AssemblySegmentRead)
async def update_segment(
    segment_id: str,
    payload: AssemblySegmentUpdate,
    session: AsyncSession = Depends(async_session),
) -> AssemblySegmentRead:
    seg, asm = await _load_segment_with_assembly(session, segment_id)

    new_in = payload.source_in_frame if payload.source_in_frame is not None else seg.source_in_frame
    new_out = (
        payload.source_out_frame
        if payload.source_out_frame is not None
        else seg.source_out_frame
    )
    new_track = payload.track_index if payload.track_index is not None else seg.track_index
    new_start = (
        payload.sequence_start_frame
        if payload.sequence_start_frame is not None
        else seg.sequence_start_frame
    )

    video = await session.get(Video, seg.video_id)
    if video is None:
        raise HTTPException(status_code=409, detail="Source video missing")
    _validate_source_bounds(
        source_in_frame=new_in, source_out_frame=new_out, video=video
    )
    duration = new_out - new_in
    await _check_no_overlap(
        session,
        assembly_id=asm.id,
        track_index=new_track,
        sequence_start_frame=new_start,
        duration=duration,
        exclude_segment_id=segment_id,
    )

    seg.source_in_frame = new_in
    seg.source_out_frame = new_out
    seg.track_index = new_track
    seg.sequence_start_frame = new_start
    if payload.label is not None:
        seg.label = payload.label
    await session.commit()
    await session.refresh(seg)
    return _segment_to_read(seg)


@router.delete("/assembly-segments/{segment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_segment(
    segment_id: str, session: AsyncSession = Depends(async_session)
) -> None:
    seg = await session.get(AssemblySegment, segment_id)
    if seg is None:
        raise HTTPException(status_code=404, detail="Segment not found")
    await session.delete(seg)
    await session.commit()
