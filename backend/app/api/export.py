"""GET /api/incidents/{id}/export.xml — Premiere XML download.

Each video in the incident becomes its own ``<sequence>`` (single video track,
clip placed at frame 0). Sync groups become a ``<sequence>`` with N stacked
video tracks, offsets applied via the clip's ``track_start_frame`` (positive
offset_frames = lane starts later on the timeline).

Markers attach to their video's clipitem — frame coordinates live in the
proxy-CFR coordinate system, which is what we declare in the XML's ``<rate>``
(matches the source's nominal r_frame_rate). Round-trip is exact.
"""
from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from sasha_common.config import get_settings
from sasha_common.db.models import (
    Incident,
    Marker,
    SyncGroup,
    SyncMember,
    Video,
)
from sasha_common.db.session import async_session
from sasha_common.log import get_logger

from app.export.premiere_xml import (
    XmlClip,
    XmlMarker,
    XmlSequence,
    build_incident_xml,
    fps_to_rate,
    serialize,
)

router = APIRouter(tags=["export"])
log = get_logger("backend.export")


async def _build_payload(session: AsyncSession, incident_id: str) -> bytes:
    incident = await session.get(Incident, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident not found")

    # Load videos + markers in one shot.
    videos_res = await session.execute(
        select(Video)
        .where(Video.incident_id == incident_id)
        .order_by(Video.created_at.asc())
        .options(selectinload(Video.markers))
    )
    videos = list(videos_res.scalars().all())
    videos_by_id = {v.id: v for v in videos}

    if not videos:
        raise HTTPException(
            status_code=400,
            detail="No videos in this incident — nothing to export.",
        )

    # Load sync groups (so we can render those as stacked-track sequences).
    sg_res = await session.execute(
        select(SyncGroup)
        .where(SyncGroup.incident_id == incident_id)
        .options(selectinload(SyncGroup.members))
    )
    sync_groups = list(sg_res.scalars().all())
    members_in_group: set[str] = set()
    for g in sync_groups:
        for m in g.members:
            members_in_group.add(m.video_id)

    sequences: list[XmlSequence] = []
    seq_counter = 0

    # 1) One sequence per stand-alone video (any not in a sync group).
    for v in videos:
        if v.id in members_in_group:
            continue
        seq_counter += 1
        sequences.append(_video_sequence(v, seq_counter))

    # 2) One sequence per sync group, with stacked video tracks.
    for g in sync_groups:
        seq_counter += 1
        sequences.append(_group_sequence(g, videos_by_id, seq_counter))

    tree = build_incident_xml(
        incident_name=incident.name or incident.case_number or incident.id,
        sequences=sequences,
    )
    return serialize(tree)


def _container_to_host_path(container_path: Path) -> Path:
    """Rewrite ``/data/...`` to the host's actual data directory so Premiere
    can find the file from outside the container."""
    settings = get_settings()
    if settings.host_data_root is None:
        return container_path
    try:
        rel = container_path.resolve().relative_to(settings.data_root.resolve())
    except ValueError:
        return container_path
    return Path(settings.host_data_root) / rel


def _video_clip(video: Video, *, clipitem_idx: int, file_idx: int, track_start: int) -> XmlClip:
    fps = video.fps or 30
    frame_count = video.frame_count or int((video.duration_seconds or 0) * fps)
    rate = fps_to_rate(fps)
    return XmlClip(
        clipitem_id=f"clip-{clipitem_idx}",
        file_id=f"file-{file_idx}",
        name=video.original_filename,
        original_path=_container_to_host_path(Path(video.original_path)),
        duration_frames=frame_count,
        in_frame=0,
        out_frame=frame_count,
        track_start_frame=track_start,
        rate=rate,
        width=video.width,
        height=video.height,
        has_audio=bool(video.audio_codec),
        markers=[_marker(m) for m in video.markers],
    )


def _video_sequence(video: Video, seq_idx: int) -> XmlSequence:
    fps = video.fps or 30
    frame_count = video.frame_count or int((video.duration_seconds or 0) * fps)
    rate = fps_to_rate(fps)
    clip = _video_clip(video, clipitem_idx=seq_idx * 10 + 1, file_idx=seq_idx * 10 + 1, track_start=0)
    return XmlSequence(
        sequence_id=f"seq-{seq_idx}",
        name=video.original_filename,
        duration_frames=frame_count,
        rate=rate,
        width=video.width or 1280,
        height=video.height or 720,
        video_tracks=[[clip]],
    )


def _group_sequence(
    group: SyncGroup,
    videos_by_id: dict[str, Video],
    seq_idx: int,
) -> XmlSequence:
    # Use the first member's rate / dims for the sequence canvas.
    first = videos_by_id.get(group.members[0].video_id) if group.members else None
    fps = (first.fps if first else 30) or 30
    rate = fps_to_rate(fps)
    width = (first.width if first else 1280) or 1280
    height = (first.height if first else 720) or 720

    # Stack each member on its own track, offset_frames worth of leading slop.
    tracks: list[list[XmlClip]] = []
    max_extent = 0
    for i, member in enumerate(group.members):
        v = videos_by_id.get(member.video_id)
        if v is None:
            continue
        clip = _video_clip(
            v,
            clipitem_idx=seq_idx * 100 + i + 1,
            file_idx=seq_idx * 100 + i + 1,
            track_start=max(0, member.offset_frames),
        )
        tracks.append([clip])
        end = max(0, member.offset_frames) + (clip.out_frame - clip.in_frame)
        if end > max_extent:
            max_extent = end

    return XmlSequence(
        sequence_id=f"seq-{seq_idx}",
        name=group.name or f"Sync group {group.id[:8]}",
        duration_frames=max_extent or 1,
        rate=rate,
        width=width,
        height=height,
        video_tracks=tracks,
    )


def _marker(m: Marker) -> XmlMarker:
    out_frame = m.end_frame if m.end_frame is not None else -1
    return XmlMarker(
        in_frame=m.start_frame,
        out_frame=out_frame,
        name=m.label,
        comment=m.description,
    )


@router.get("/incidents/{incident_id}/export.xml")
async def export_incident_xml(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> Response:
    body = await _build_payload(session, incident_id)
    incident = await session.get(Incident, incident_id)
    case = incident.case_number if incident else incident_id
    safe_case = "".join(c if c.isalnum() or c in "-_" else "_" for c in case) or incident_id
    filename = f"sasha-{safe_case}.xml"
    log.info("export_xml", incident_id=incident_id, bytes=len(body))
    return Response(
        content=body,
        media_type="application/xml",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )
