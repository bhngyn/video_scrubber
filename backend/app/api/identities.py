"""Identity CRUD + auto-clusters + detection-overlay endpoints.

Backs the Case Board "People & Things" tab. The fuzzy-detection problem
(visually-similar uniforms, lighting changes) means we never present
auto-clusters as ground truth — these endpoints maintain the user's
curation alongside the auto suggestions.
"""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import (
    Identity,
    IdentityExclusion,
    IdentityMember,
    Incident,
    Video,
    VideoDetection,
    new_id,
)
from video_explorer_common.db.session import async_session

from app.schemas.identity import (
    AddExclusionRequest,
    AddExclusionResponse,
    AssignMembersRequest,
    AssignMembersResponse,
    AutoClusters,
    DetectionAtFrame,
    DetectionSummary,
    DetectionSummaryEntry,
    DetectionsAtFrame,
    IdentityCreate,
    IdentityMemberRead,
    IdentityRead,
    IdentityUpdate,
    IdentityWithMembers,
)
from app.services.identity_clusters import (
    DEFAULT_CLUSTER_THRESHOLD,
    compute_auto_clusters,
)


router = APIRouter(tags=["identities"])


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------------------
# Identity CRUD
# ---------------------------------------------------------------------------


async def _identity_with_counts(
    session: AsyncSession, identity: Identity
) -> IdentityRead:
    """Decorate an Identity row with its member_count + a representative
    detection id (highest-confidence member). Cheap; one COUNT + one
    indexed SELECT per identity."""
    count = (
        await session.execute(
            select(func.count(IdentityMember.id)).where(
                IdentityMember.identity_id == identity.id
            )
        )
    ).scalar_one()
    rep_row = await session.execute(
        select(IdentityMember.detection_id, VideoDetection.confidence)
        .join(VideoDetection, VideoDetection.id == IdentityMember.detection_id)
        .where(IdentityMember.identity_id == identity.id)
        .order_by(VideoDetection.confidence.desc())
        .limit(1)
    )
    rep = rep_row.first()
    rep_id = int(rep[0]) if rep else None

    return IdentityRead.model_validate(
        {
            "id": identity.id,
            "incident_id": identity.incident_id,
            "label": identity.label,
            "kind": identity.kind,
            "notes": identity.notes,
            "color": identity.color,
            "locked": identity.locked,
            "created_at": identity.created_at,
            "updated_at": identity.updated_at,
            "member_count": int(count),
            "representative_detection_id": rep_id,
        }
    )


@router.get(
    "/incidents/{incident_id}/identities",
    response_model=list[IdentityRead],
)
async def list_identities(
    incident_id: str,
    session: AsyncSession = Depends(async_session),
) -> list[IdentityRead]:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    res = await session.execute(
        select(Identity)
        .where(Identity.incident_id == incident_id)
        .order_by(Identity.created_at.asc())
    )
    out: list[IdentityRead] = []
    for ident in res.scalars().all():
        out.append(await _identity_with_counts(session, ident))
    return out


@router.post(
    "/incidents/{incident_id}/identities",
    response_model=IdentityRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_identity(
    incident_id: str,
    payload: IdentityCreate,
    session: AsyncSession = Depends(async_session),
) -> IdentityRead:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    ident = Identity(
        id=new_id(),
        incident_id=incident_id,
        label=payload.label,
        kind=payload.kind,
        notes=payload.notes,
        color=payload.color,
    )
    session.add(ident)
    await session.commit()
    await session.refresh(ident)
    return await _identity_with_counts(session, ident)


@router.get(
    "/identities/{identity_id}",
    response_model=IdentityWithMembers,
)
async def get_identity(
    identity_id: str,
    session: AsyncSession = Depends(async_session),
) -> IdentityWithMembers:
    ident = await session.get(Identity, identity_id)
    if ident is None:
        raise HTTPException(status_code=404, detail="Identity not found")
    member_rows = await session.execute(
        select(IdentityMember)
        .where(IdentityMember.identity_id == identity_id)
        .order_by(IdentityMember.created_at.asc())
    )
    members = [IdentityMemberRead.model_validate(m) for m in member_rows.scalars().all()]
    excl_rows = await session.execute(
        select(IdentityExclusion.detection_id).where(
            IdentityExclusion.identity_id == identity_id
        )
    )
    return IdentityWithMembers(
        identity=await _identity_with_counts(session, ident),
        members=members,
        exclusions=[int(d) for (d,) in excl_rows.all()],
    )


@router.patch(
    "/identities/{identity_id}",
    response_model=IdentityRead,
)
async def update_identity(
    identity_id: str,
    payload: IdentityUpdate,
    session: AsyncSession = Depends(async_session),
) -> IdentityRead:
    ident = await session.get(Identity, identity_id)
    if ident is None:
        raise HTTPException(status_code=404, detail="Identity not found")
    changed = False
    if payload.label is not None:
        ident.label = payload.label
        changed = True
    if payload.kind is not None:
        ident.kind = payload.kind
        changed = True
    if payload.notes is not None:
        ident.notes = payload.notes
        changed = True
    if payload.color is not None:
        ident.color = payload.color
        changed = True
    if payload.locked is not None:
        ident.locked = payload.locked
        changed = True
    if changed:
        ident.updated_at = _utcnow()
        await session.commit()
        await session.refresh(ident)
    return await _identity_with_counts(session, ident)


@router.delete(
    "/identities/{identity_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_identity(
    identity_id: str,
    session: AsyncSession = Depends(async_session),
) -> None:
    ident = await session.get(Identity, identity_id)
    if ident is None:
        raise HTTPException(status_code=404, detail="Identity not found")
    await session.delete(ident)  # cascades members + exclusions
    await session.commit()


# ---------------------------------------------------------------------------
# Membership
# ---------------------------------------------------------------------------


@router.post(
    "/identities/{identity_id}/members",
    response_model=AssignMembersResponse,
)
async def assign_members(
    identity_id: str,
    payload: AssignMembersRequest,
    session: AsyncSession = Depends(async_session),
) -> AssignMembersResponse:
    """Assign N detections to an identity.

    A detection in a *different* identity is reassigned to this one
    (manual source); the user's last gesture wins.
    """
    ident = await session.get(Identity, identity_id)
    if ident is None:
        raise HTTPException(status_code=404, detail="Identity not found")
    if ident.locked:
        raise HTTPException(
            status_code=409, detail="Identity is locked; unlock to modify"
        )

    existing = await session.execute(
        select(IdentityMember.detection_id, IdentityMember.identity_id).where(
            IdentityMember.detection_id.in_(payload.detection_ids)
        )
    )
    by_det: dict[int, str] = {int(d): str(i) for d, i in existing.all()}

    added = 0
    moved = 0
    skipped = 0
    for det_id in payload.detection_ids:
        cur = by_det.get(int(det_id))
        if cur == identity_id:
            skipped += 1
            continue
        # Drop the old membership row (FK unique on detection_id forces
        # us to make space for the new one).
        if cur:
            await session.execute(
                delete(IdentityMember).where(
                    IdentityMember.detection_id == int(det_id)
                )
            )
            moved += 1
        else:
            added += 1
        session.add(
            IdentityMember(
                identity_id=identity_id,
                detection_id=int(det_id),
                source=payload.source,
                confidence=payload.confidence,
            )
        )

    if added or moved:
        ident.updated_at = _utcnow()
    await session.commit()
    return AssignMembersResponse(added=added, moved=moved, skipped=skipped)


@router.delete(
    "/identity-members/{member_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def remove_member(
    member_id: int,
    session: AsyncSession = Depends(async_session),
) -> None:
    m = await session.get(IdentityMember, member_id)
    if m is None:
        raise HTTPException(status_code=404, detail="Member not found")
    ident = await session.get(Identity, m.identity_id)
    if ident is not None and ident.locked:
        raise HTTPException(status_code=409, detail="Identity is locked")
    await session.delete(m)
    if ident is not None:
        ident.updated_at = _utcnow()
    await session.commit()


# ---------------------------------------------------------------------------
# Exclusions
# ---------------------------------------------------------------------------


@router.post(
    "/identities/{identity_id}/exclusions",
    response_model=AddExclusionResponse,
)
async def add_exclusions(
    identity_id: str,
    payload: AddExclusionRequest,
    session: AsyncSession = Depends(async_session),
) -> AddExclusionResponse:
    ident = await session.get(Identity, identity_id)
    if ident is None:
        raise HTTPException(status_code=404, detail="Identity not found")

    existing = await session.execute(
        select(IdentityExclusion.detection_id).where(
            IdentityExclusion.identity_id == identity_id
        )
    )
    have = {int(d) for (d,) in existing.all()}
    added = 0
    skipped = 0
    for det_id in payload.detection_ids:
        if int(det_id) in have:
            skipped += 1
            continue
        session.add(
            IdentityExclusion(identity_id=identity_id, detection_id=int(det_id))
        )
        added += 1
    if added:
        ident.updated_at = _utcnow()
        await session.commit()
    return AddExclusionResponse(added=added, skipped=skipped)


@router.delete(
    "/identity-exclusions/{exclusion_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def remove_exclusion(
    exclusion_id: int,
    session: AsyncSession = Depends(async_session),
) -> None:
    excl = await session.get(IdentityExclusion, exclusion_id)
    if excl is None:
        raise HTTPException(status_code=404, detail="Exclusion not found")
    await session.delete(excl)
    await session.commit()


# ---------------------------------------------------------------------------
# Auto-clusters (suggestions) + detection summaries
# ---------------------------------------------------------------------------


@router.get(
    "/incidents/{incident_id}/auto-clusters",
    response_model=AutoClusters,
)
async def get_auto_clusters(
    incident_id: str,
    threshold: float = Query(DEFAULT_CLUSTER_THRESHOLD, ge=-1.0, le=1.0),
    classes: str | None = Query(
        None, description="Comma-separated YOLO class filter."
    ),
    encoder: str | None = Query(None),
    hide_assigned: bool = Query(True),
    session: AsyncSession = Depends(async_session),
) -> AutoClusters:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    cls_tuple = (
        tuple(c.strip() for c in classes.split(",") if c.strip())
        if classes
        else None
    )
    return await compute_auto_clusters(
        session,
        incident_id=incident_id,
        classes=cls_tuple,
        threshold=threshold,
        encoder=encoder,
        hide_assigned=hide_assigned,
    )


@router.get(
    "/incidents/{incident_id}/detection-summary",
    response_model=DetectionSummary,
)
async def get_detection_summary(
    incident_id: str,
    session: AsyncSession = Depends(async_session),
) -> DetectionSummary:
    if (await session.get(Incident, incident_id)) is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    rows = await session.execute(
        select(
            VideoDetection.class_name,
            func.count(VideoDetection.id),
            func.count(func.distinct(VideoDetection.video_id)),
            VideoDetection.encoder,
        )
        .join(Video, Video.id == VideoDetection.video_id)
        .where(Video.incident_id == incident_id)
        .group_by(VideoDetection.class_name, VideoDetection.encoder)
        .order_by(func.count(VideoDetection.id).desc())
    )
    by_class: dict[str, dict[str, int]] = {}
    encoders_seen: set[str] = set()
    total = 0
    for cls, count, vcount, enc in rows.all():
        encoders_seen.add(str(enc))
        agg = by_class.setdefault(str(cls), {"count": 0, "video_count": 0})
        agg["count"] += int(count)
        agg["video_count"] = max(agg["video_count"], int(vcount))
        total += int(count)
    return DetectionSummary(
        incident_id=incident_id,
        encoder=next(iter(encoders_seen), None) if encoders_seen else None,
        total_detections=total,
        by_class=[
            DetectionSummaryEntry(class_name=k, **v)
            for k, v in sorted(by_class.items(), key=lambda kv: -kv[1]["count"])
        ],
    )


@router.get(
    "/videos/{video_id}/detections",
    response_model=DetectionsAtFrame,
)
async def get_detections_at_frame(
    video_id: str,
    frame: int = Query(..., ge=0),
    radius: int = Query(
        15, ge=0, le=300,
        description="Frame tolerance — return detections within ± this many frames.",
    ),
    session: AsyncSession = Depends(async_session),
) -> DetectionsAtFrame:
    """Detections at or near ``frame`` for the player overlay.

    Sampling is sparse, so an exact-frame match is rare; ``radius``
    lets the UI render persistent boxes through inter-sample frames
    (the box won't pop in/out as the user scrubs).
    """
    if (await session.get(Video, video_id)) is None:
        raise HTTPException(status_code=404, detail="Video not found")
    res = await session.execute(
        select(VideoDetection, IdentityMember.identity_id, Identity.label, Identity.color)
        .outerjoin(IdentityMember, IdentityMember.detection_id == VideoDetection.id)
        .outerjoin(Identity, Identity.id == IdentityMember.identity_id)
        .where(VideoDetection.video_id == video_id)
        .where(VideoDetection.frame_number >= frame - radius)
        .where(VideoDetection.frame_number <= frame + radius)
        .order_by(VideoDetection.frame_number.asc())
    )
    detections: list[DetectionAtFrame] = []
    for det, ident_id, ident_label, ident_color in res.all():
        detections.append(
            DetectionAtFrame(
                detection_id=det.id,
                frame_number=det.frame_number,
                seconds=det.seconds,
                class_name=det.class_name,
                confidence=det.confidence,
                bbox_x=det.bbox_x,
                bbox_y=det.bbox_y,
                bbox_w=det.bbox_w,
                bbox_h=det.bbox_h,
                identity_id=ident_id,
                identity_label=ident_label,
                identity_color=ident_color,
            )
        )
    return DetectionsAtFrame(
        video_id=video_id,
        frame_number=frame,
        detections=detections,
    )
