"""Proxy job: H.264 main, all-intra, 720p max, faststart, AAC 128k.

Recipe taken from CLAUDE.md. ``-vsync cfr`` is the load-bearing piece for VFR
sources (the X/Twitter mobile encode in our fixture set has avg_frame_rate
drifting from r_frame_rate, which would otherwise cause sub-frame seek drift).

ffmpeg progress is emitted on stderr; we parse ``out_time_ms=`` and update the
job's progress field so the UI shows live %.
"""
from __future__ import annotations

import asyncio
import re
import time

from sasha_common.db.models import JobKind
from sasha_common.storage import (
    ensure_derived_layout,
    proxy_path,
)

from .base import JobContext, register, stream_subprocess


_OUT_TIME_RE = re.compile(r"out_time_ms=(\d+)")
_PROGRESS_FLUSH_INTERVAL_S = 1.0


@register(JobKind.proxy)
async def run(ctx: JobContext) -> None:
    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    src = ctx.video.original_path
    duration = ctx.video.duration_seconds

    ensure_derived_layout(incident_id, video_id)
    target = proxy_path(incident_id, video_id)
    # Keep the .mp4 extension at the end so ffmpeg can infer the muxer.
    target_partial = target.parent / "proxy.partial.mp4"

    # Recipe per CLAUDE.md. -vsync cfr coerces VFR; -g 1 + -keyint_min 1 gives
    # all-intra (every frame a keyframe → frame-accurate seek).
    args = [
        "ffmpeg",
        "-hide_banner",
        "-y",
        "-i",
        src,
        "-c:v",
        "libx264",
        "-profile:v",
        "main",
        "-preset",
        "fast",
        "-crf",
        "23",
        "-g",
        "1",
        "-keyint_min",
        "1",
        "-vf",
        "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-vsync",
        "cfr",
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:2",
        "-nostats",
        str(target_partial),
    ]
    ctx.log("proxy: " + " ".join(args))

    last_progress = 0
    last_flush = time.monotonic()
    pending_flush = False
    loop = asyncio.get_running_loop()

    def on_stderr_line(line: str) -> None:
        nonlocal last_progress, last_flush, pending_flush
        ctx.log_file.write(line + "\n")
        m = _OUT_TIME_RE.search(line)
        if m and duration:
            current_s = int(m.group(1)) / 1_000_000
            pct = max(0, min(99, int(current_s / duration * 100)))
            if pct != last_progress:
                last_progress = pct
                ctx.job.progress = pct
                now = time.monotonic()
                if not pending_flush and now - last_flush >= _PROGRESS_FLUSH_INTERVAL_S:
                    pending_flush = True
                    last_flush = now

                    def _done(_task: object) -> None:
                        nonlocal pending_flush
                        pending_flush = False

                    task = loop.create_task(ctx.flush_progress())
                    task.add_done_callback(_done)

    rc, _stdout, stderr = await stream_subprocess(args, on_stderr_line=on_stderr_line)
    if rc != 0:
        try:
            target_partial.unlink(missing_ok=True)
        except OSError:
            pass
        raise RuntimeError(f"ffmpeg rc={rc}: {stderr.strip()[-1000:]}")

    target_partial.replace(target)
    ctx.log(f"proxy: wrote {target} ({target.stat().st_size} bytes)")
    await ctx.set_progress(100)
