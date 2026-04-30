"""Find videos in an incident whose original SHA-256 matches another's.

These are byte-identical re-uploads — the test-video bulk-ingest UI makes it
easy to add the same file twice. They're noisy in scene-matches (perfect
phash hits at every floor sample) and useful to surface separately so the
user can prune them. Videos whose ``original_hash`` is still null (i.e. the
hash ingest job hasn't completed) are ignored — they may resolve to a
duplicate later, but we don't speculate.
"""
from __future__ import annotations

from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Video

from app.schemas.duplicates import DuplicateGroup, IncidentDuplicates
from app.schemas.video import VideoRead


async def find_incident_duplicates(
    session: AsyncSession,
    incident_id: str,
) -> IncidentDuplicates:
    res = await session.execute(
        select(Video)
        .where(Video.incident_id == incident_id)
        .where(Video.original_hash.is_not(None))
        .order_by(Video.created_at.asc())
    )
    by_hash: dict[str, list[Video]] = defaultdict(list)
    for v in res.scalars().all():
        by_hash[v.original_hash].append(v)
    groups = [
        DuplicateGroup(
            original_hash=h,
            videos=[VideoRead.model_validate(v) for v in vs],
        )
        for h, vs in by_hash.items()
        if len(vs) > 1
    ]
    return IncidentDuplicates(incident_id=incident_id, groups=groups)


__all__ = ["find_incident_duplicates"]
