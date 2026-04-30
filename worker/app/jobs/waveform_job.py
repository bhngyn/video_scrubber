"""Waveform peaks (1s, 100ms, 10ms tiers).

ffmpeg pipes mono int16 PCM at 48kHz to our stdout reader; we reduce in fixed
buckets and write the binary format documented in
:mod:`video_explorer_common.ingest.waveform`.

A single job per tier so they can run independently — the timeline starts to
populate after the coarse 1s tier, finer tiers light up later.
"""
from __future__ import annotations

import asyncio
import struct
from pathlib import Path

from video_explorer_common.db.models import JobKind
from video_explorer_common.ingest.waveform import (
    HEADER_LEN,
    PAIR_FMT,
    write_header,
)
from video_explorer_common.storage import (
    ensure_derived_layout,
    waveform_path,
)

from .base import JobContext, SUBPROCESS_PIPE_LIMIT, read_pipe_line, register


SAMPLE_RATE = 48_000

# bucket size in samples per tier
_BUCKET_SAMPLES = {
    JobKind.waveform_1s: SAMPLE_RATE,           # 48 000 samples = 1 s
    JobKind.waveform_100ms: SAMPLE_RATE // 10,  # 4 800 = 100 ms
    JobKind.waveform_10ms: SAMPLE_RATE // 100,  # 480 = 10 ms
}

_TIER_LABEL = {
    JobKind.waveform_1s: "1s",
    JobKind.waveform_100ms: "100ms",
    JobKind.waveform_10ms: "10ms",
}


async def _run_waveform(ctx: JobContext, kind: JobKind) -> None:
    bucket = _BUCKET_SAMPLES[kind]
    label = _TIER_LABEL[kind]
    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    src = ctx.video.original_path
    duration = ctx.video.duration_seconds or 0.0

    ensure_derived_layout(incident_id, video_id)
    target = waveform_path(incident_id, video_id, label)
    target_partial = target.with_suffix(target.suffix + ".part")

    args = [
        "ffmpeg",
        "-hide_banner",
        "-y",
        "-i",
        src,
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(SAMPLE_RATE),
        "-f",
        "s16le",
        "pipe:1",
    ]
    ctx.log(f"waveform[{label}]: " + " ".join(args))

    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        limit=SUBPROCESS_PIPE_LIMIT,
    )
    assert proc.stdout is not None and proc.stderr is not None

    stderr_buf: list[str] = []

    async def drain_stderr() -> None:
        while True:
            line = await read_pipe_line(proc.stderr)
            if not line:
                break
            stderr_buf.append(line.decode("utf-8", errors="replace"))

    stderr_task = asyncio.create_task(drain_stderr())

    # Stream PCM, reduce per-bucket. Two passes would let us count buckets
    # exactly up front, but we don't want to read the whole file twice. Instead
    # we write the header at the end via a partial file + truncate trick.
    # Easiest: write pairs to a body file, then write header + body to target.
    body_path = target_partial.with_suffix(".body")
    pair_count = 0
    bytes_per_sample = 2  # int16 mono
    chunk_bytes = bucket * bytes_per_sample

    # Reusable buffers.
    leftover = b""
    last_progress_pct = 0
    expected_total = int(SAMPLE_RATE * duration) if duration else 0

    with body_path.open("wb") as body:
        total_samples = 0
        eof = False
        while not eof:
            # Fill ``buf`` with at least one full bucket OR drain to EOF.
            buf = leftover
            while len(buf) < chunk_bytes:
                data = await proc.stdout.read(chunk_bytes - len(buf))
                if not data:
                    eof = True
                    break
                buf += data
            # Process whole buckets in this slice.
            offset = 0
            while offset + chunk_bytes <= len(buf):
                bucket_bytes = buf[offset : offset + chunk_bytes]
                samples = struct.unpack_from(f"<{bucket}h", bucket_bytes)
                lo = min(samples)
                hi = max(samples)
                body.write(struct.pack(PAIR_FMT, lo, hi))
                pair_count += 1
                total_samples += bucket
                offset += chunk_bytes
            leftover = buf[offset:]

            # Progress updates roughly every ~5%.
            if expected_total:
                pct = max(0, min(99, int(total_samples / expected_total * 100)))
                if pct >= last_progress_pct + 5:
                    last_progress_pct = pct
                    ctx.job.progress = pct
                    await ctx.flush_progress()

        # Flush trailing partial bucket as a single (min, max).
        if leftover:
            tail = leftover[: len(leftover) // 2 * 2]
            n = len(tail) // 2
            if n > 0:
                samples = struct.unpack_from(f"<{n}h", tail)
                body.write(struct.pack(PAIR_FMT, min(samples), max(samples)))
                pair_count += 1

    rc = await proc.wait()
    await stderr_task
    if rc != 0:
        body_path.unlink(missing_ok=True)
        raise RuntimeError(
            f"ffmpeg rc={rc} (waveform {label}): {''.join(stderr_buf).strip()[-1000:]}"
        )

    # Stitch header + body atomically.
    with target_partial.open("wb") as out:
        write_header(
            out,
            channels=1,
            sample_rate=SAMPLE_RATE,
            bucket_samples=bucket,
            num_buckets=pair_count,
        )
        with body_path.open("rb") as body:
            while True:
                chunk = body.read(64 * 1024)
                if not chunk:
                    break
                out.write(chunk)
    body_path.unlink(missing_ok=True)
    target_partial.replace(target)
    size = target.stat().st_size
    expected = HEADER_LEN + pair_count * struct.calcsize(PAIR_FMT)
    if size != expected:
        raise RuntimeError(
            f"waveform size mismatch: {size} != {expected} (buckets={pair_count})"
        )
    ctx.log(f"waveform[{label}]: wrote {target} buckets={pair_count} bytes={size}")
    await ctx.set_progress(100)


@register(JobKind.waveform_1s)
async def run_1s(ctx: JobContext) -> None:
    await _run_waveform(ctx, JobKind.waveform_1s)


@register(JobKind.waveform_100ms)
async def run_100ms(ctx: JobContext) -> None:
    await _run_waveform(ctx, JobKind.waveform_100ms)


@register(JobKind.waveform_10ms)
async def run_10ms(ctx: JobContext) -> None:
    await _run_waveform(ctx, JobKind.waveform_10ms)
