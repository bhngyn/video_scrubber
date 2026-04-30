"""Vision ingest job: per-sampled-frame object detection + embedding.

Sample positions reuse the phash sampler (motion-driven + floor every 10s,
capped at 600 per video) so the two indices line up frame-for-frame and a
hit in one is meaningful next to the other.

Frame extraction: one ffmpeg invocation per sample, decoding to a single
JPEG on stdout that PIL reads in. ~600 ffmpeg spawns per video sounds
heavy, but proxy decode is cheap and the alternative — one big ffmpeg
pass with a ``select`` filter — gets brittle when the sample list is
sparse over a long video. Revisit if the per-call overhead dominates real
runs.

Output:
- DB rows in ``video_frame_embeddings`` (one per sample) and
  ``video_detections`` (zero-to-N per sample).
- Sidecar ``detections.json`` for human inspection.
- Sidecar ``embeddings.bin`` raw float32 dump for recovery.

Requires the encoder pipeline (torch + ultralytics + Pillow). When those
deps are missing — typical for the slim in-container worker — the job
fails loudly with a clear "install vision deps" message rather than
crashing with an opaque ImportError. The host vision worker
(``scripts/vision_worker_host.py``) ships them in a venv on Apple
Silicon, which is the supported path.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

from sqlalchemy import delete

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import (
    JobKind,
    VideoDetection,
    VideoFrameEmbedding,
)
from video_explorer_common.storage import (
    detections_path,
    embeddings_path,
    ensure_derived_layout,
    motion_path,
    proxy_path,
)
from video_explorer_common.vision import is_available, load_pipeline

from .base import JobContext, register, stream_subprocess
from .phash_job import select_sample_seconds


@register(JobKind.vision)
async def run(ctx: JobContext) -> None:
    if not is_available():
        raise RuntimeError(
            "vision: torch / ultralytics / Pillow not installed in this "
            "process. Run `make install-vision-worker` on Apple Silicon to "
            "set up the host venv with MPS acceleration. To run the in-"
            "container fallback, rebuild the worker image with the optional "
            "ML extras enabled and restart with VISION_MAX_CONCURRENCY=1."
        )

    incident_id = ctx.video.incident_id
    video_id = ctx.video.id
    fps = ctx.video.fps or 0.0
    duration = ctx.video.duration_seconds or 0.0
    if not fps or duration <= 0:
        raise RuntimeError("vision: probe metadata missing fps/duration")

    proxy = proxy_path(incident_id, video_id)
    if not proxy.exists():
        raise RuntimeError(f"vision: proxy missing at {proxy}")

    ensure_derived_layout(incident_id, video_id)

    motion_file = motion_path(incident_id, video_id)
    motion_samples: list[float] | None = None
    if motion_file.exists():
        try:
            mraw = json.loads(motion_file.read_text())
            motion_samples = [float(x) for x in (mraw.get("samples") or [])]
        except (json.JSONDecodeError, OSError, TypeError, ValueError) as exc:
            ctx.log(f"vision: motion.json unreadable ({exc}); floor-only sampling")
    else:
        ctx.log("vision: motion.json absent; floor-only sampling")

    sample_secs = select_sample_seconds(motion_samples, duration)
    if not sample_secs:
        ctx.log("vision: zero samples (zero-duration source); nothing to do")
        await _write_empty(incident_id, video_id, ctx)
        return

    settings = get_settings()
    encoder_name = settings.vision_encoder
    ctx.set_stage("loading model")
    ctx.set_progress_detail(f"{encoder_name}+{settings.vision_detector}")
    await ctx.flush_progress()

    # Build the pipeline on a worker thread — torch.hub.load is slow and
    # blocks. Subsequent calls return the singleton instantly.
    await asyncio.to_thread(load_pipeline)

    ctx.log(
        f"vision: {len(sample_secs)} samples encoder={encoder_name} "
        f"detector={settings.vision_detector} device={settings.vision_device}"
    )

    out_detections: list[dict] = []
    out_embeddings: list[bytes] = []
    detection_rows_to_add: list[VideoDetection] = []
    embedding_rows_to_add: list[VideoFrameEmbedding] = []

    ctx.set_stage("embedding")
    n = len(sample_secs)
    for i, sec in enumerate(sample_secs):
        frame_number = int(round(sec * fps))
        ctx.set_progress_detail(f"{i+1}/{n} frames")
        # Cheap: int math on the in-memory job row + commit once per ~5%.
        progress_pct = max(1, min(99, int((i + 1) / n * 100)))
        if progress_pct != ctx.job.progress:
            await ctx.set_progress(progress_pct)
            if i % 20 == 0:
                await ctx.flush_progress()

        try:
            frame_bytes = await _extract_frame_bytes(proxy, sec)
        except RuntimeError as exc:
            ctx.log(f"vision: skip second={sec}: {exc}")
            continue

        try:
            result = await asyncio.to_thread(_run_pipeline_on_bytes, frame_bytes)
        except Exception as exc:  # noqa: BLE001
            ctx.log(f"vision: encoder error at second={sec}: {exc}")
            continue

        embedding_rows_to_add.append(
            VideoFrameEmbedding(
                video_id=video_id,
                frame_number=frame_number,
                seconds=float(sec),
                encoder=result.encoder,
                embedding=result.frame_embedding,
            )
        )
        out_embeddings.append(result.frame_embedding)

        for det in result.detections:
            detection_rows_to_add.append(
                VideoDetection(
                    video_id=video_id,
                    frame_number=frame_number,
                    seconds=float(sec),
                    class_name=det.class_name,
                    confidence=det.confidence,
                    bbox_x=det.bbox_x,
                    bbox_y=det.bbox_y,
                    bbox_w=det.bbox_w,
                    bbox_h=det.bbox_h,
                    encoder=result.encoder,
                    embedding=det.embedding,
                )
            )
            out_detections.append(
                {
                    "frame": frame_number,
                    "seconds": round(float(sec), 3),
                    "class": det.class_name,
                    "confidence": round(det.confidence, 4),
                    "bbox": [det.bbox_x, det.bbox_y, det.bbox_w, det.bbox_h],
                }
            )

    ctx.set_stage("writing")
    ctx.set_progress_detail(
        f"{len(embedding_rows_to_add)} frames · {len(detection_rows_to_add)} detections"
    )
    await ctx.flush_progress()

    # Idempotent: replace any existing rows for this video so a re-run after
    # an encoder change leaves a clean state.
    await ctx.session.execute(
        delete(VideoFrameEmbedding).where(VideoFrameEmbedding.video_id == video_id)
    )
    await ctx.session.execute(
        delete(VideoDetection).where(VideoDetection.video_id == video_id)
    )
    for r in embedding_rows_to_add:
        ctx.session.add(r)
    for r in detection_rows_to_add:
        ctx.session.add(r)
    await ctx.session.flush()

    await _write_sidecars(
        incident_id,
        video_id,
        encoder_name=encoder_name,
        detections=out_detections,
        embedding_blobs=out_embeddings,
    )

    ctx.set_stage(None)
    ctx.set_progress_detail(None)
    await ctx.set_progress(100)


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _run_pipeline_on_bytes(frame_bytes: bytes):
    """Thread-target: open the bytes as a PIL image and run the pipeline.

    Importing PIL here (not at module level) is intentional — it lets the
    job module import in worker contexts that don't have Pillow (the
    in-container slim worker). The ``is_available()`` check at the top of
    ``run()`` short-circuits before we ever reach this function.
    """
    import io

    from PIL import Image

    from video_explorer_common.vision import load_pipeline

    with Image.open(io.BytesIO(frame_bytes)) as img:
        img.load()
        if img.mode != "RGB":
            img = img.convert("RGB")
        return load_pipeline().run(img)


async def _extract_frame_bytes(proxy: Path, second: float) -> bytes:
    """Extract one frame at ``second`` from the proxy as JPEG bytes.

    Uses ``-ss`` *before* ``-i`` for fast seek; acceptable here because the
    proxy is all-intra so per-frame fidelity at any second is preserved.
    """
    args = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{second:.3f}",
        "-i",
        str(proxy),
        "-frames:v",
        "1",
        "-c:v",
        "mjpeg",
        "-q:v",
        "2",
        "-f",
        "image2pipe",
        "-",
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(
            f"ffmpeg rc={proc.returncode}: {stderr.decode('utf-8', errors='replace')[-300:]}"
        )
    if not stdout:
        raise RuntimeError("ffmpeg produced no frame data")
    return stdout


async def _write_empty(incident_id: str, video_id: str, ctx: JobContext) -> None:
    out = detections_path(incident_id, video_id)
    out.write_text(json.dumps({"count": 0, "samples": []}))
    embeddings_path(incident_id, video_id).write_bytes(b"")
    await ctx.set_progress(100)


async def _write_sidecars(
    incident_id: str,
    video_id: str,
    *,
    encoder_name: str,
    detections: list[dict],
    embedding_blobs: list[bytes],
) -> None:
    det_path = detections_path(incident_id, video_id)
    det_partial = det_path.with_suffix(".json.part")
    det_partial.write_text(
        json.dumps(
            {
                "count": len(detections),
                "encoder": encoder_name,
                "samples": detections,
            }
        )
    )
    det_partial.replace(det_path)

    emb_path = embeddings_path(incident_id, video_id)
    emb_partial = emb_path.with_suffix(".bin.part")
    with emb_partial.open("wb") as fh:
        for blob in embedding_blobs:
            fh.write(blob)
    emb_partial.replace(emb_path)
