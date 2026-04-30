"""Motion intensity per second.

Run ffmpeg's ``select='gt(scene,0)'`` filter with ``metadata=print`` to get a
``lavfi.scene_score`` for every frame that has any scene change. We bin the
scores into one-second slots and keep the maximum, producing a small JSON
file the timeline renders as a column histogram.
"""
from __future__ import annotations

import asyncio
import json
import math
import re
from pathlib import Path

from video_explorer_common.db.models import JobKind
from video_explorer_common.storage import (
    ensure_derived_layout,
    motion_path,
)

from .base import JobContext, SUBPROCESS_PIPE_LIMIT, read_pipe_line, register


_PTS_TIME_RE = re.compile(r"pts_time:([\d\.]+)")
_SCENE_SCORE_RE = re.compile(r"lavfi\.scene_score=([\d\.eE+\-]+)")


@register(JobKind.motion)
async def run(ctx: JobContext) -> None:
    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    src = ctx.video.original_path
    duration = ctx.video.duration_seconds or 0.0

    ensure_derived_layout(incident_id, video_id)
    out_path = motion_path(incident_id, video_id)
    partial = out_path.with_suffix(".json.part")

    # ffmpeg writes scene-change scores to stderr. We avoid the metadata=print
    # filter's file= sidecar (less portable across ffmpeg builds) and just
    # read it from stderr inline.
    args = [
        "ffmpeg",
        "-hide_banner",
        "-nostats",
        "-i",
        src,
        "-vf",
        "select='gt(scene,0)',metadata=print",
        "-an",
        "-f",
        "null",
        "-",
    ]
    ctx.log("motion: " + " ".join(args))

    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        limit=SUBPROCESS_PIPE_LIMIT,
    )
    assert proc.stderr is not None

    interval = 1.0  # one bucket per second
    buckets = max(1, math.ceil(duration) if duration else 1)
    samples = [0.0] * buckets
    pending_pts: float | None = None

    while True:
        line = await read_pipe_line(proc.stderr)
        if not line:
            break
        try:
            text = line.decode("utf-8", errors="replace")
        except UnicodeDecodeError:
            continue
        m = _PTS_TIME_RE.search(text)
        if m:
            try:
                pending_pts = float(m.group(1))
            except ValueError:
                pending_pts = None
            continue
        m = _SCENE_SCORE_RE.search(text)
        if m and pending_pts is not None:
            try:
                score = float(m.group(1))
            except ValueError:
                pending_pts = None
                continue
            slot = int(pending_pts // interval)
            if 0 <= slot < buckets and score > samples[slot]:
                samples[slot] = score
            pending_pts = None

    rc = await proc.wait()
    if rc != 0:
        raise RuntimeError(f"ffmpeg rc={rc} (motion)")

    payload = {
        "interval_s": interval,
        "duration": duration,
        "fps": ctx.video.fps,
        "samples": [round(x, 4) for x in samples],
    }
    partial.write_text(json.dumps(payload))
    partial.replace(out_path)
    ctx.log(
        f"motion: wrote {out_path} samples={len(samples)} max={max(samples or [0]):.4f}"
    )
    await ctx.set_progress(100)
