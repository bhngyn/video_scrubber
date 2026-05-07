"""Thumbnail sprite jobs.

Two tiers:
- ``thumbs_1s``: one frame per second of source (or wider stride for very long
  videos). Used at coarse timeline zoom.
- ``thumbs_5f``: one frame per 5 source frames (or wider stride for very long
  videos). Used at fine zoom.

Output: a single JPG sprite (tile grid) plus a small JSON manifest the
frontend uses to map (timestamp / frame) → (col, row) within the sprite.
We keep tile sizes small so even a 22-min video fits one sprite.

Sprite tile count is capped at ``_MAX_TILES_PER_SPRITE`` (4096) to stay
comfortably below WebGL texture limits (max 16 384 px side on most GPUs; at
96 × 54 px per tile a 64 × 64 grid is 6 144 × 3 456 px — well within range)
and to limit the RAM the phash worker uses when it opens the sprite with
``Image.open(...).load()``.  For a 9-hour video the uncapped ``thumbs_5f``
would be ~21 000 × 12 000 px.  The computed sampling interval is stored in
the manifest (``interval_seconds`` / ``interval_frames``) so the frontend
can still map any timestamp or frame number to the correct sprite tile.
"""
from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path

from video_explorer_common.db.models import JobKind
from video_explorer_common.storage import (
    ensure_derived_layout,
    thumbs_manifest_path,
    thumbs_sprite_path,
)

from .base import JobContext, register, stream_subprocess


# Tile sizes are conservative; they're just for the timeline strip.
_TILE_W = 96
_TILE_H = 54  # works for both 16:9 and vertical (will be letterboxed by scale)
_TILE_W_FINE = 48
_TILE_H_FINE = 27

# Hard cap on tiles per sprite so we stay below WebGL texture limits and keep
# phash sprite-load RAM reasonable even for multi-hour evidence recordings.
_MAX_TILES_PER_SPRITE = 4096


def _compute_interval_seconds(duration: float) -> float:
    """Return the coarse-tier sampling interval (seconds) for a given duration.

    For videos shorter than or equal to ``_MAX_TILES_PER_SPRITE`` seconds the
    interval stays at 1.0 (one tile per second, original behaviour).  Longer
    videos get a proportionally wider stride so the tile count never exceeds
    the cap.
    """
    return max(1.0, math.ceil(duration / _MAX_TILES_PER_SPRITE))


def _compute_stride(frame_count: int) -> int:
    """Return the fine-tier frame stride for a given total frame count.

    For clips shorter than or equal to ``5 * _MAX_TILES_PER_SPRITE`` frames the
    stride stays at 5 (one tile per 5 frames, original behaviour).  Longer
    clips get a wider stride so the tile count never exceeds the cap.
    """
    return max(5, math.ceil(frame_count / _MAX_TILES_PER_SPRITE))


def _grid_cols(count: int) -> int:
    """Pick a roughly-square sprite grid."""
    if count <= 0:
        return 1
    side = int(math.ceil(math.sqrt(count)))
    return max(1, side)


async def _run_thumbs(
    ctx: JobContext,
    *,
    label: str,
    select_expr: str,
    expected_count: int,
    tile_w: int,
    tile_h: int,
    interval_seconds: float | None = None,
    interval_frames: int | None = None,
) -> None:
    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    src = ctx.video.original_path

    if expected_count <= 0:
        ctx.log(f"thumbs[{label}]: nothing to do (expected_count=0)")
        # Write a minimal sprite + manifest so consumers don't need to special-case.
        ensure_derived_layout(incident_id, video_id)
        sprite = thumbs_sprite_path(incident_id, video_id, label)
        manifest = thumbs_manifest_path(incident_id, video_id, label)
        sprite.write_bytes(b"")
        manifest.write_text(
            json.dumps(
                {
                    "tile_w": tile_w,
                    "tile_h": tile_h,
                    "cols": 0,
                    "rows": 0,
                    "count": 0,
                    "interval": label,
                    "interval_seconds": interval_seconds,
                    "interval_frames": interval_frames,
                }
            )
        )
        await ctx.set_progress(100)
        return

    cols = _grid_cols(expected_count)
    rows = math.ceil(expected_count / cols)
    ensure_derived_layout(incident_id, video_id)
    sprite = thumbs_sprite_path(incident_id, video_id, label)
    manifest = thumbs_manifest_path(incident_id, video_id, label)
    partial = sprite.with_suffix(".part.jpg")

    # Build a single sprite via the tile filter. We stretch each frame to the
    # tile box without preserving aspect — at 48×27 / 96×54 the distortion is
    # invisible, and avoiding scale+pad sidesteps the well-known autorotate
    # ordering issue with rotated mobile sources (scale produces post-rotate
    # dimensions, then a pad to a smaller box fails).
    vf = (
        f"select='{select_expr}',"
        f"setpts=N/FRAME_RATE/TB,"
        f"scale={tile_w}:{tile_h}:flags=lanczos,"
        f"tile={cols}x{rows}"
    )
    args = [
        "ffmpeg",
        "-hide_banner",
        "-y",
        "-i",
        src,
        "-vf",
        vf,
        "-frames:v",
        "1",
        "-q:v",
        "5",
        "-an",
        str(partial),
    ]
    ctx.log(f"thumbs[{label}]: " + " ".join(args))
    rc, _stdout, stderr = await stream_subprocess(args, on_stderr_line=ctx.log)
    if rc != 0:
        partial.unlink(missing_ok=True)
        raise RuntimeError(f"ffmpeg rc={rc}: {stderr.strip()[-1000:]}")

    if not partial.exists():
        raise RuntimeError("thumbs: ffmpeg produced no sprite")

    partial.replace(sprite)

    manifest.write_text(
        json.dumps(
            {
                "tile_w": tile_w,
                "tile_h": tile_h,
                "cols": cols,
                "rows": rows,
                "count": expected_count,
                "interval": label,
                "interval_seconds": interval_seconds,
                "interval_frames": interval_frames,
                "fps": ctx.video.fps,
                "duration_seconds": ctx.video.duration_seconds,
            }
        )
    )
    ctx.log(
        f"thumbs[{label}]: wrote {sprite} ({cols}x{rows}, {expected_count} tiles, "
        f"{sprite.stat().st_size} bytes)"
    )
    await ctx.set_progress(100)


@register(JobKind.thumbs_1s)
async def run_1s(ctx: JobContext) -> None:
    fps = ctx.video.fps or 0
    duration = ctx.video.duration_seconds or 0
    if not fps or not duration:
        raise RuntimeError("thumbs_1s: probe metadata missing fps/duration")
    interval_seconds = _compute_interval_seconds(duration)
    expected = max(1, int(math.ceil(duration / interval_seconds)))
    # Use a timestamp-difference select expression so it works for both integer
    # and fractional FPS, and respects the computed interval for long videos.
    select_expr = (
        f"isnan(prev_selected_t)+gte(t-prev_selected_t\\,{interval_seconds})"
    )
    await _run_thumbs(
        ctx,
        label="1s",
        select_expr=select_expr,
        expected_count=expected,
        tile_w=_TILE_W,
        tile_h=_TILE_H,
        interval_seconds=interval_seconds,
        interval_frames=None,
    )


@register(JobKind.thumbs_5f)
async def run_5f(ctx: JobContext) -> None:
    fps = ctx.video.fps or 0
    frame_count = ctx.video.frame_count or 0
    if not fps or not frame_count:
        raise RuntimeError("thumbs_5f: probe metadata missing fps/frame_count")
    stride = _compute_stride(frame_count)
    expected = max(1, frame_count // stride)
    # Select every Nth frame (0-indexed), where N is the computed stride.
    select_expr = f"not(mod(n\\,{stride}))"
    await _run_thumbs(
        ctx,
        label="5f",
        select_expr=select_expr,
        expected_count=expected,
        tile_w=_TILE_W_FINE,
        tile_h=_TILE_H_FINE,
        interval_seconds=None,
        interval_frames=stride,
    )
