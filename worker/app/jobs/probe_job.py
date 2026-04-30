"""ffprobe the original; populate Video.* metadata.

Stores BOTH ``r_frame_rate`` (the *nominal* rate, used for Premiere XML) and
``avg_frame_rate`` (the empirical average, useful for VFR detection). The
canonical ``fps`` is derived from ``r_frame_rate`` and matches the rate that
``-vsync cfr`` will lock the proxy to in M4.
"""
from __future__ import annotations

import json
from fractions import Fraction
from pathlib import Path

from video_explorer_common.db.models import JobKind

from .base import JobContext, register, stream_subprocess


def _rate_to_float(rate: str | None) -> float | None:
    if not rate or rate == "0/0":
        return None
    try:
        return float(Fraction(rate))
    except (ValueError, ZeroDivisionError):
        return None


@register(JobKind.probe)
async def run(ctx: JobContext) -> None:
    path = Path(ctx.video.original_path)
    if not path.exists():
        raise FileNotFoundError(f"original missing: {path}")

    args = [
        "ffprobe",
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        str(path),
    ]
    ctx.log("probe: " + " ".join(args))
    rc, stdout, stderr = await stream_subprocess(args, on_stderr_line=ctx.log)
    if rc != 0:
        raise RuntimeError(f"ffprobe rc={rc}: {stderr.strip()[-500:]}")

    data = json.loads(stdout)
    streams = data.get("streams", [])
    fmt = data.get("format", {})

    video_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if video_stream is None:
        raise RuntimeError("ffprobe: no video stream found")

    r_frame_rate = video_stream.get("r_frame_rate")
    avg_frame_rate = video_stream.get("avg_frame_rate")
    fps = _rate_to_float(r_frame_rate) or _rate_to_float(avg_frame_rate)

    duration = None
    for src in (fmt.get("duration"), video_stream.get("duration")):
        if src:
            try:
                duration = float(src)
                break
            except ValueError:
                pass

    frame_count: int | None = None
    nb_frames = video_stream.get("nb_frames")
    if nb_frames and nb_frames.isdigit():
        frame_count = int(nb_frames)
    elif duration is not None and fps:
        frame_count = int(round(duration * fps))

    ctx.video.r_frame_rate = r_frame_rate
    ctx.video.avg_frame_rate = avg_frame_rate
    ctx.video.fps = fps
    ctx.video.duration_seconds = duration
    ctx.video.frame_count = frame_count
    ctx.video.width = video_stream.get("width")
    ctx.video.height = video_stream.get("height")
    ctx.video.codec = video_stream.get("codec_name")
    ctx.video.audio_codec = audio_stream.get("codec_name") if audio_stream else None

    ctx.log(
        f"probe: fps={fps} r={r_frame_rate} avg={avg_frame_rate} "
        f"dur={duration} frames={frame_count} "
        f"size={ctx.video.width}x{ctx.video.height} codec={ctx.video.codec} "
        f"audio={ctx.video.audio_codec}"
    )
    await ctx.set_progress(100)
