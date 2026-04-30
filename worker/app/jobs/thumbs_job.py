"""Thumbnail sprite jobs.

Two tiers:
- ``thumbs_1s``: one frame per second of source. Used at coarse timeline zoom.
- ``thumbs_5f``: one frame per 5 source frames. Used at fine zoom.

Output: a single JPG sprite (tile grid) plus a small JSON manifest the
frontend uses to map (timestamp / frame) → (col, row) within the sprite.
We keep tile sizes small so even a 22-min video fits one sprite.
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
    expected = max(1, int(duration))  # one per second of source
    # `select='not(mod(n,fps))'` trips on integer-fps; for fractional FPS we
    # use ``isnan(prev_selected_t)+gte(t-prev_selected_t,1)``. Simplest robust
    # form is the timestamp-difference one.
    select_expr = "isnan(prev_selected_t)+gte(t-prev_selected_t\\,1)"
    await _run_thumbs(
        ctx,
        label="1s",
        select_expr=select_expr,
        expected_count=expected,
        tile_w=_TILE_W,
        tile_h=_TILE_H,
    )


@register(JobKind.thumbs_5f)
async def run_5f(ctx: JobContext) -> None:
    fps = ctx.video.fps or 0
    frame_count = ctx.video.frame_count or 0
    if not fps or not frame_count:
        raise RuntimeError("thumbs_5f: probe metadata missing fps/frame_count")
    expected = max(1, frame_count // 5)
    # Every 5 source frames.
    select_expr = "not(mod(n\\,5))"
    await _run_thumbs(
        ctx,
        label="5f",
        select_expr=select_expr,
        expected_count=expected,
        tile_w=_TILE_W_FINE,
        tile_h=_TILE_H_FINE,
    )
