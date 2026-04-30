"""SHA-256 over the original file. Required — no other job runs until it's done.

CPU work happens in a thread executor so we don't block the asyncio loop.
Hash matters for chain of custody; once stored it is immutable.
"""
from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path

from video_explorer_common.db.models import JobKind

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
    await ctx.set_progress(100)
