"""Perceptual hashing for cross-video scene-match suggestions.

Reads the existing ``thumbs_1s`` sprite (one tile per second of source) and
crops a tile per chosen sample second — no separate ffmpeg pass. Each tile
is hashed with ``imagehash.phash`` (DCT, 64-bit) and the results are written
to ``video_phashes`` plus a ``phashes.json`` sidecar.

Sampling: scene-change boundaries from ``motion.json`` (above
``SCENE_THRESHOLD``) plus a floor sample every ``PHASH_FLOOR_INTERVAL_S`` so
static footage still has coverage. Capped at ``MAX_SAMPLES_PER_VIDEO``.

Reusing the thumb sprite is intentional: pHash downsamples its input to 32×32
internally, so feeding it the 96×54 tile gives essentially the same hash as
re-extracting the original frame at full resolution. The savings — one
ffmpeg pass per video — keeps phash from doubling the analysis-pool load.

Hard prereqs:
- ``thumbs_1s.jpg`` + manifest (provides the frame data)
- ``motion.json`` is *optional*; absent ⇒ floor-only sampling.

Enqueued post-completion of thumbs_1s (motion optional). See
runner._on_job_completed and runner._maybe_enqueue_phash.
"""
from __future__ import annotations

import asyncio
import json
from typing import Sequence

import imagehash
from PIL import Image
from sqlalchemy import delete

from video_explorer_common.db.models import JobKind, VideoPhash, phash_to_signed64
from video_explorer_common.storage import (
    ensure_derived_layout,
    motion_path,
    phashes_path,
    thumbs_manifest_path,
    thumbs_sprite_path,
)

from .base import JobContext, register


SCENE_THRESHOLD = 0.3
PHASH_FLOOR_INTERVAL_S = 10.0
MAX_SAMPLES_PER_VIDEO = 600


def select_sample_seconds(
    motion_samples: Sequence[float] | None,
    duration: float,
    *,
    threshold: float = SCENE_THRESHOLD,
    floor_interval: float = PHASH_FLOOR_INTERVAL_S,
    max_samples: int = MAX_SAMPLES_PER_VIDEO,
) -> list[int]:
    """Pick integer-second sample indices: scene boundaries + floor + endpoints.

    Returns a sorted, deduplicated list. Always includes second 0 and the
    last full second so head/tail are represented even on flat footage.
    """
    if duration <= 0:
        return []
    last = max(0, int(duration) - 1)

    secs: set[int] = {0}
    if last > 0:
        secs.add(last)
    if motion_samples:
        for i, score in enumerate(motion_samples):
            if score >= threshold:
                secs.add(i)

    # Floor: walk left-to-right and insert intermediate ticks where the gap
    # to the next existing sample exceeds floor_interval.
    ordered = sorted(secs)
    floor_extra: list[int] = []
    prev = ordered[0]
    for s in ordered[1:]:
        gap = s - prev
        if gap > floor_interval:
            n_extra = int(gap // floor_interval)
            for k in range(1, n_extra + 1):
                cand = prev + int(round(k * floor_interval))
                if cand < s:
                    floor_extra.append(cand)
        prev = s
    secs.update(floor_extra)

    out = sorted(secs)
    if len(out) > max_samples:
        step = len(out) / max_samples
        out = [out[int(i * step)] for i in range(max_samples)]
    return out


def _phash_signed_int(tile: Image.Image) -> int:
    """Return ``imagehash.phash(tile)`` as a signed 64-bit int."""
    h = imagehash.phash(tile)
    bits = int(str(h), 16)
    return phash_to_signed64(bits)


@register(JobKind.phash)
async def run(ctx: JobContext) -> None:
    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    fps = ctx.video.fps or 0.0
    duration = ctx.video.duration_seconds or 0.0
    if not fps or duration <= 0:
        raise RuntimeError("phash: probe metadata missing fps/duration")

    sprite = thumbs_sprite_path(incident_id, video_id, "1s")
    manifest = thumbs_manifest_path(incident_id, video_id, "1s")
    if not sprite.exists() or not manifest.exists():
        raise RuntimeError(
            "phash: thumbs_1s missing — phash must be enqueued only after "
            "thumbs_1s reaches ready"
        )

    ensure_derived_layout(incident_id, video_id)
    out_path = phashes_path(incident_id, video_id)
    partial = out_path.with_suffix(".json.part")

    if sprite.stat().st_size == 0:
        ctx.log("phash: thumbs_1s sprite empty (zero-duration source); nothing to do")
        partial.write_text(json.dumps({"count": 0, "samples": []}))
        partial.replace(out_path)
        await ctx.set_progress(100)
        return

    mdata = json.loads(manifest.read_text())
    cols = int(mdata.get("cols") or 0)
    rows = int(mdata.get("rows") or 0)
    tile_w = int(mdata.get("tile_w") or 0)
    tile_h = int(mdata.get("tile_h") or 0)
    count = int(mdata.get("count") or 0)
    if cols <= 0 or rows <= 0 or tile_w <= 0 or tile_h <= 0 or count <= 0:
        raise RuntimeError(f"phash: thumbs_1s manifest malformed: {mdata}")

    motion_file = motion_path(incident_id, video_id)
    motion_samples: list[float] | None = None
    if motion_file.exists():
        try:
            mraw = json.loads(motion_file.read_text())
            motion_samples = [float(x) for x in (mraw.get("samples") or [])]
        except (json.JSONDecodeError, OSError, TypeError, ValueError) as exc:
            ctx.log(f"phash: motion.json unreadable ({exc}); floor-only sampling")
    else:
        ctx.log("phash: motion.json absent; floor-only sampling")

    sample_secs = select_sample_seconds(motion_samples, duration)
    sample_secs = [s for s in sample_secs if 0 <= s < count]
    ctx.log(
        f"phash: {len(sample_secs)} samples / {count} sprite tiles "
        f"(duration={duration:.1f}s, motion_buckets={len(motion_samples or [])})"
    )

    if not sample_secs:
        partial.write_text(json.dumps({"count": 0, "samples": []}))
        partial.replace(out_path)
        await ctx.set_progress(100)
        return

    ctx.set_stage("hashing")
    ctx.set_progress_detail(f"{len(sample_secs)} samples")

    # Hash on a worker thread — Pillow + DCT are CPU-bound and would otherwise
    # block the event loop while every other coro waits.
    def hash_all() -> list[tuple[int, float, int]]:
        results: list[tuple[int, float, int]] = []
        with Image.open(sprite) as sp:
            sp.load()
            for sec in sample_secs:
                col = sec % cols
                row = sec // cols
                left = col * tile_w
                top = row * tile_h
                tile = sp.crop((left, top, left + tile_w, top + tile_h))
                ph = _phash_signed_int(tile)
                frame = int(round(sec * fps))
                results.append((frame, float(sec), ph))
        return results

    hashed = await asyncio.to_thread(hash_all)

    # Replace any stale phash rows for this video, then bulk-insert.
    await ctx.session.execute(
        delete(VideoPhash).where(VideoPhash.video_id == video_id)
    )
    for frame, secs, ph in hashed:
        ctx.session.add(
            VideoPhash(
                video_id=video_id,
                frame_number=frame,
                seconds=secs,
                phash=ph,
            )
        )
    await ctx.session.flush()

    payload = {
        "count": len(hashed),
        "samples": [
            {"frame": f, "seconds": round(s, 3), "phash": p}
            for f, s, p in hashed
        ],
    }
    partial.write_text(json.dumps(payload))
    partial.replace(out_path)
    ctx.log(f"phash: wrote {out_path} count={len(hashed)}")
    await ctx.set_progress(100)
