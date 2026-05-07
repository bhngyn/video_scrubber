"""Proxy job: H.264 main, all-intra, 720p max, faststart, AAC 128k.

Recipe taken from CLAUDE.md. ``-vsync cfr`` is the load-bearing piece for VFR
sources (the X/Twitter mobile encode in our fixture set has avg_frame_rate
drifting from r_frame_rate, which would otherwise cause sub-frame seek drift).

ffmpeg progress is emitted on stderr; we parse ``out_time_ms=`` and update the
job's progress field so the UI shows live %.
"""
from __future__ import annotations

import asyncio
import os
import re
import time

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import JobKind
from video_explorer_common.ingest.proxy_validate import validate_proxy_or_raise
from video_explorer_common.storage import (
    ensure_proxy_layout,
    proxy_path,
)

# Refuse to start an encode if the proxy filesystem has less than this free.
# Picked so a typical 720p body-cam clip (a few hundred MB) has headroom while
# also catching "drive unmounted" → ``statvfs`` of an empty mountpoint reports
# the host root's free space, but a missing mountpoint raises FileNotFoundError
# which we surface verbatim.
_MIN_FREE_BYTES = 256 * 1024 * 1024

from .base import JobContext, register, stream_subprocess


_OUT_TIME_RE = re.compile(r"out_time_ms=(\d+)")
_PROGRESS_FLUSH_INTERVAL_S = 1.0
# Whitelist mirrors x264's preset names. An unknown value would crash ffmpeg
# mid-job; better to fall back loudly here than fail every proxy until the env
# is fixed.
_VALID_X264_PRESETS = frozenset(
    {
        "ultrafast",
        "superfast",
        "veryfast",
        "faster",
        "fast",
        "medium",
        "slow",
        "slower",
        "veryslow",
        "placebo",
    }
)


@register(JobKind.proxy)
async def run(ctx: JobContext) -> None:
    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    src = ctx.video.original_path
    duration = ctx.video.duration_seconds

    ensure_proxy_layout(incident_id, video_id)
    target = proxy_path(incident_id, video_id)
    # Keep the .mp4 extension at the end so ffmpeg can infer the muxer.
    target_partial = target.parent / "proxy.partial.mp4"

    try:
        stv = os.statvfs(target.parent)
        free_bytes = stv.f_bavail * stv.f_frsize
    except OSError as exc:
        raise RuntimeError(
            f"proxy storage at {target.parent} unreachable: {exc}"
        ) from exc
    if free_bytes < _MIN_FREE_BYTES:
        raise RuntimeError(
            f"proxy storage at {target.parent} has only {free_bytes} bytes free "
            f"(minimum {_MIN_FREE_BYTES}); is the external drive full or unmounted?"
        )

    ctx.set_stage("preparing")
    settings = get_settings()
    preset = settings.proxy_x264_preset
    if preset not in _VALID_X264_PRESETS:
        ctx.log(f"proxy: ignoring unknown PROXY_X264_PRESET={preset!r}, using veryfast")
        preset = "veryfast"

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
        preset,
        "-crf",
        "23",
        "-g",
        "1",
        "-keyint_min",
        "1",
        "-vf",
        "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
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
                # Stage = "encoding"; detail = "M:SS / M:SS" so the user sees
                # forward motion without watching a single % tick.
                ctx.set_stage("encoding")
                d_m, d_s = divmod(int(duration), 60)
                c_m, c_s = divmod(int(current_s), 60)
                ctx.set_progress_detail(
                    f"{c_m}:{c_s:02d} / {d_m}:{d_s:02d}"
                )
                now = time.monotonic()
                if not pending_flush and now - last_flush >= _PROGRESS_FLUSH_INTERVAL_S:
                    pending_flush = True
                    last_flush = now

                    def _done(_task: object) -> None:
                        nonlocal pending_flush
                        pending_flush = False

                    task = loop.create_task(ctx.flush_progress())
                    task.add_done_callback(_done)

    stall_timeout = settings.proxy_stall_timeout_s if settings.proxy_stall_timeout_s > 0 else None
    rc, _stdout, stderr = await stream_subprocess(
        args,
        on_stderr_line=on_stderr_line,
        inactivity_timeout_s=stall_timeout,
    )
    if rc != 0:
        try:
            target_partial.unlink(missing_ok=True)
        except OSError:
            pass
        raise RuntimeError(f"ffmpeg rc={rc}: {stderr.strip()[-1000:]}")

    target_partial.replace(target)
    ctx.log(f"proxy: wrote {target} ({target.stat().st_size} bytes)")

    # Post-encode validation. ffmpeg can mux a file that lacks a decodable SPS
    # — the file is well-formed but unplayable. Raise so the runner flips the
    # job to failed; the UI then exposes the "Re-encode proxy" recovery path.
    ctx.set_stage("validating")
    ctx.set_progress_detail(None)
    await asyncio.to_thread(validate_proxy_or_raise, target)
    ctx.log(f"proxy: validated decodable video packets in {target}")

    ctx.set_stage(None)
    await ctx.set_progress(100)
