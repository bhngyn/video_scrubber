"""SHA-256 over the original file. Required — no other job runs until it's done.

CPU work happens in a thread executor so we don't block the asyncio loop.
Hash matters for chain of custody; once stored it is immutable.

Cross-incident dedup: after computing the digest, check whether any earlier
video has the same ``original_hash`` and (if so) record a pointer in
``duplicate_of_video_id``. This is advisory only — ingestion is never
refused, since the same content may legitimately be re-encoded or
re-collected as separate evidence.
"""
from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path

from sqlalchemy import select

from video_explorer_common.db.models import JobKind, Video

from .base import JobContext, register


CHUNK = 1024 * 1024  # 1 MiB


def _sha256_file(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    total = 0
    with path.open("rb") as f:
        while True:
            chunk = f.read(CHUNK)
            if not chunk:
                break
            h.update(chunk)
            total += len(chunk)
    return h.hexdigest(), total


@register(JobKind.hash)
async def run(ctx: JobContext) -> None:
    path = Path(ctx.video.original_path)
    if not path.exists():
        raise FileNotFoundError(f"original missing: {path}")

    ctx.log(f"hash: starting on {path}")
    loop = asyncio.get_running_loop()
    digest, total = await loop.run_in_executor(None, _sha256_file, path)
    ctx.log(f"hash: sha256={digest} bytes={total}")

    ctx.video.original_hash = digest

    # Cross-incident dedup. We point at the *earliest* matching video so a
    # cluster of three duplicates resolves to a single canonical original
    # instead of forming a chain that breaks if one node is deleted. This
    # also means re-running the hash job (e.g. after a corrupt-file refetch)
    # converges on the same answer regardless of insertion order.
    earlier = await ctx.session.execute(
        select(Video.id, Video.incident_id, Video.original_filename)
        .where(Video.original_hash == digest)
        .where(Video.id != ctx.video.id)
        .order_by(Video.created_at.asc(), Video.id.asc())
        .limit(1)
    )
    match = earlier.first()
    if match is not None:
        ctx.video.duplicate_of_video_id = match.id
        ctx.log(
            f"hash: duplicate-of {match.id} "
            f"(incident={match.incident_id}, file={match.original_filename!r})"
        )
    else:
        # Defensive: a previously-set pointer should be cleared if the file's
        # hash changes (e.g. after re-ingest of a different original). In
        # practice the hash is immutable once computed, but the pipeline can
        # be re-run via the diag requeue endpoint.
        ctx.video.duplicate_of_video_id = None

    await ctx.set_progress(100)
