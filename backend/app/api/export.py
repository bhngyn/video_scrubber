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

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import (
    Assembly,
    AssemblySegment,
    Incident,
    Marker,
    SyncGroup,
    SyncMember,
    Video,
)
from video_explorer_common.db.session import async_session
from video_explorer_common.log import get_logger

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


def _require_host_data_root() -> None:
    """Refuse to produce a Premiere XML if HOST_DATA_ROOT is unset.

    Without it, ``<pathurl>`` reflects the container's ``/data/...`` path
    which the investigator's host machine can't resolve — Premiere opens
    the file with every clip "media offline". A 409 with an actionable
    message is far less expensive than producing a broken artifact.
    """
    if get_settings().host_data_root is None:
        raise HTTPException(
            status_code=409,
            detail=(
                "HOST_DATA_ROOT is unset. Set it in .env to the absolute host "
                "path of the data/ directory (e.g. /Users/you/projects/sasha/data) "
                "and restart the backend before exporting."
            ),
        )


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

    # Load assemblies.
    asm_res = await session.execute(
        select(Assembly)
        .where(Assembly.incident_id == incident_id)
        .options(selectinload(Assembly.segments))
    )
    assemblies = list(asm_res.scalars().all())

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

    # 3) One sequence per assembly — multi-track, multiple clips per track.
    for a in assemblies:
        seq_counter += 1
        sequences.append(build_assembly_sequence(a, videos_by_id, seq_counter))

    tree = build_incident_xml(
        incident_name=incident.name or incident.case_number or incident.id,
        sequences=sequences,
    )
    return serialize(tree)


async def _build_assembly_payload(session: AsyncSession, assembly_id: str) -> tuple[bytes, str]:
    """XML containing only this assembly. Returns (bytes, suggested_filename)."""
    res = await session.execute(
        select(Assembly).where(Assembly.id == assembly_id).options(selectinload(Assembly.segments))
    )
    asm = res.scalar_one_or_none()
    if asm is None:
        raise HTTPException(status_code=404, detail="Assembly not found")
    incident = await session.get(Incident, asm.incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail="Incident missing")

    # Load all videos referenced by the assembly's segments + their markers.
    video_ids = {s.video_id for s in asm.segments}
    if video_ids:
        videos_res = await session.execute(
            select(Video).where(Video.id.in_(video_ids)).options(selectinload(Video.markers))
        )
        videos = list(videos_res.scalars().all())
    else:
        videos = []
    videos_by_id = {v.id: v for v in videos}

    seq = build_assembly_sequence(asm, videos_by_id, 1)
    tree = build_incident_xml(
        incident_name=asm.name or f"Assembly {asm.id[:8]}",
        sequences=[seq],
    )
    body = serialize(tree)
    safe_name = "".join(c if c.isalnum() or c in "-_" else "_" for c in (asm.name or asm.id)) or asm.id
    return body, f"video-explorer-assembly-{safe_name}.xml"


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


def _markers_inside(video: Video, in_frame: int, out_frame: int) -> list[XmlMarker]:
    """Markers whose start frame falls inside [in_frame, out_frame); their
    frames are returned **rebased to the source coordinate system** (Premiere
    expects clipitem-internal frames to use source coordinates), so we keep
    them as-is — Premiere handles offset-to-track-position via <start>."""
    out: list[XmlMarker] = []
    for m in video.markers:
        if m.start_frame < in_frame or m.start_frame >= out_frame:
            continue
        out.append(_marker(m))
    return out


def build_assembly_sequence(
    assembly: Assembly,
    videos_by_id: dict[str, Video],
    seq_idx: int,
) -> XmlSequence:
    """Emit a multi-track sequence with one clipitem per AssemblySegment.

    The sequence rate is the assembly's stored frame_rate / ntsc. Each clip's
    own rate matches its source video (Premiere will conform on import). Per
    CLAUDE.md hard rule, <pathurl> points at the **original** path (rewritten
    through HOST_DATA_ROOT for the host filesystem)."""
    rate = fps_to_rate(assembly.frame_rate, ntsc_hint=assembly.ntsc)

    # Group segments by track, sort by sequence position within each track.
    tracks_map: dict[int, list[AssemblySegment]] = {}
    for seg in assembly.segments:
        tracks_map.setdefault(seg.track_index, []).append(seg)
    for segs in tracks_map.values():
        segs.sort(key=lambda s: s.sequence_start_frame)

    # Pick canvas dims from the first segment's source (or 1280x720 fallback).
    width = 1280
    height = 720
    if assembly.segments:
        first_video = videos_by_id.get(assembly.segments[0].video_id)
        if first_video:
            width = first_video.width or width
            height = first_video.height or height

    max_extent = 0
    tracks: list[list[XmlClip]] = []
    for track_idx in sorted(tracks_map.keys()):
        track_clips: list[XmlClip] = []
        for i, seg in enumerate(tracks_map[track_idx]):
            video = videos_by_id.get(seg.video_id)
            if video is None:
                continue
            duration = seg.source_out_frame - seg.source_in_frame
            video_fps = video.fps or assembly.frame_rate
            video_rate = fps_to_rate(video_fps)
            video_frame_count = video.frame_count or duration
            clip = XmlClip(
                clipitem_id=f"clip-asm-{seq_idx}-{track_idx}-{i}",
                file_id=f"file-asm-{seq_idx}-{track_idx}-{i}",
                name=seg.label or video.original_filename,
                original_path=_container_to_host_path(Path(video.original_path)),
                duration_frames=video_frame_count,
                in_frame=seg.source_in_frame,
                out_frame=seg.source_out_frame,
                track_start_frame=seg.sequence_start_frame,
                rate=video_rate,
                width=video.width,
                height=video.height,
                has_audio=bool(video.audio_codec),
                markers=_markers_inside(video, seg.source_in_frame, seg.source_out_frame),
            )
            track_clips.append(clip)
            end = seg.sequence_start_frame + duration
            if end > max_extent:
                max_extent = end
        if track_clips:
            tracks.append(track_clips)

    return XmlSequence(
        sequence_id=f"seq-{seq_idx}",
        name=assembly.name or f"Assembly {assembly.id[:8]}",
        duration_frames=max_extent or 1,
        rate=rate,
        width=width,
        height=height,
        video_tracks=tracks,
    )


@router.get("/incidents/{incident_id}/export.xml")
async def export_incident_xml(
    incident_id: str, session: AsyncSession = Depends(async_session)
) -> Response:
    _require_host_data_root()
    body = await _build_payload(session, incident_id)
    incident = await session.get(Incident, incident_id)
    case = incident.case_number if incident else incident_id
    safe_case = "".join(c if c.isalnum() or c in "-_" else "_" for c in case) or incident_id
    filename = f"video-explorer-{safe_case}.xml"
    log.info("export_xml", incident_id=incident_id, bytes=len(body))
    return Response(
        content=body,
        media_type="application/xml",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


@router.get("/assemblies/{assembly_id}/export.xml")
async def export_assembly_xml(
    assembly_id: str, session: AsyncSession = Depends(async_session)
) -> Response:
    _require_host_data_root()
    body, filename = await _build_assembly_payload(session, assembly_id)
    log.info("export_assembly_xml", assembly_id=assembly_id, bytes=len(body))
    return Response(
        content=body,
        media_type="application/xml",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )
