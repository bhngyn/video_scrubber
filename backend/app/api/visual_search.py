"""Embedding-based visual search.

Three entry points:

  * ``POST /api/visual-search/from-image`` — multipart image upload.
    Embed via the encoder-only loader, search the global library.
  * ``POST /api/visual-search/from-frame-region`` — JSON
    ``{video_id, frame, bbox?}``. Server extracts the crop from the
    proxy and embeds. ``bbox`` is normalized 0..1; missing means
    "embed the full frame."
  * ``POST /api/visual-search/from-detection/{detection_id}`` —
    re-embed-free shortcut. Loads the stored detection's embedding
    and searches with it. Used by the People & Things tab.

All three return the same ``VisualSearchResults`` shape so the UI can
share the results panel.

Embedding routing: backend images don't ship torch by default — that's
hundreds of MB and slower than the warm host MPS worker. So the path
order is:

  1. ``VISION_HOST_QUERY_URL`` reachable → POST the image, use what comes
     back. This is the normal Apple-Silicon path.
  2. Local torch present → embed in-process. Linux fallback for users
     who installed the in-container vision deps.
  3. Neither → 503 with a "start the host worker" message that the UI
     turns into an actionable banner.
"""
from __future__ import annotations

import asyncio
import io
import subprocess
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import Video, VideoDetection
from video_explorer_common.db.session import async_session
from video_explorer_common.storage import proxy_path
from video_explorer_common.vision import (
    DEFAULT_ENCODER,
    embedding_dim,
    is_encoder_available,
    load_encoder_only,
)

from app.schemas.visual_search import VisualSearchResults
from app.services.host_vision_query import (
    embed_via_host,
    host_query_url,
    pil_image_to_jpeg_bytes,
)
from app.services.visual_search import (
    DEFAULT_THRESHOLD,
    DEFAULT_TOP_K,
    MAX_TOP_K,
    search_embedding_global,
)


router = APIRouter(prefix="/visual-search", tags=["visual-search"])


_NO_ENCODER_MESSAGE = (
    "Visual search needs an encoder. Start the host worker "
    "(`make install-vision-worker` then `make vision-worker`, or "
    "`launchctl start com.video-explorer.vision-worker`) — that gives the "
    "backend a fast MPS embedding path. On Linux, set "
    "VISION_MAX_CONCURRENCY=1 and rebuild the worker container with the "
    "vision extras installed."
)


def _embed_pil_image_local(img) -> tuple[bytes, str]:
    """Embed via the in-process encoder (torch must be importable)."""
    encoder = load_encoder_only()
    return encoder.embed(img), encoder.encoder_name


async def _embed_image(img) -> tuple[bytes, str]:
    """Pick the fastest available encoder and run it.

    Order: host worker (MPS) → in-process torch (CPU) → 503. We don't
    cache "host healthy" — the probe is cheap and a worker that just
    crashed should fail-over within one query.
    """
    if host_query_url():
        jpeg = await asyncio.to_thread(pil_image_to_jpeg_bytes, img)
        result = await embed_via_host(jpeg)
        if result is not None:
            return result
        # Host URL configured but unreachable. Fall through to local; if
        # local is also unavailable the 503 below names both options.

    if is_encoder_available():
        return await asyncio.to_thread(_embed_pil_image_local, img)

    raise HTTPException(status_code=503, detail=_NO_ENCODER_MESSAGE)


# DoS guards on the visual-search image upload. nginx caps body size at 50G
# (intentionally lax for video uploads), but a *query image* should be tiny.
# 25 MB covers any sane camera-capture or screenshot, leaves no room for a
# pixel bomb.
_MAX_QUERY_IMAGE_BYTES = 25 * 1024 * 1024
# Hard ceiling on decoded pixel count. PIL's MAX_IMAGE_PIXELS default is 89M;
# we cap at 40M (e.g. 8000×5000) — well above any real-world investigation
# query, well below the threshold where decompression eats GBs of RAM.
_MAX_QUERY_IMAGE_PIXELS = 40 * 1_000_000


def _read_uploaded_image(data: bytes):
    from PIL import Image

    if len(data) > _MAX_QUERY_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Image too large: {len(data)} bytes > {_MAX_QUERY_IMAGE_BYTES}",
        )
    try:
        img = Image.open(io.BytesIO(data))
        # Reject pixel bombs BEFORE allocating the full raster.
        w, h = img.size
        if w * h > _MAX_QUERY_IMAGE_PIXELS:
            raise HTTPException(
                status_code=413,
                detail=f"Image dimensions too large: {w}x{h} > {_MAX_QUERY_IMAGE_PIXELS} pixels",
            )
        img.load()
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status_code=400, detail=f"Could not decode image: {exc}"
        ) from exc
    if img.mode != "RGB":
        img = img.convert("RGB")
    return img


@router.post("/from-image", response_model=VisualSearchResults)
async def search_from_image(
    image: UploadFile = File(...),
    threshold: float = Form(DEFAULT_THRESHOLD),
    top_k: int = Form(DEFAULT_TOP_K),
    classes: str | None = Form(None, description="Comma-separated YOLO class filter"),
    session: AsyncSession = Depends(async_session),
) -> VisualSearchResults:
    raw = await image.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty upload")
    img = _read_uploaded_image(raw)
    embedding_bytes, encoder_name = await _embed_image(img)
    return await search_embedding_global(
        session,
        query_bytes=embedding_bytes,
        encoder=encoder_name,
        embedding_dim=embedding_dim(encoder_name),
        threshold=threshold,
        top_k=top_k,
        classes=tuple(_parse_classes(classes)) if classes else None,
    )


@router.post("/from-frame-region", response_model=VisualSearchResults)
async def search_from_frame_region(
    payload: dict[str, Any],
    session: AsyncSession = Depends(async_session),
) -> VisualSearchResults:
    """Body: {video_id, frame, bbox?: {x, y, w, h} normalized 0..1}.

    Server-side extract: avoids round-tripping the full proxy frame
    through the client. Drops you onto an embedding query in one call.
    """
    video_id = payload.get("video_id")
    frame = payload.get("frame")
    bbox = payload.get("bbox")
    threshold = float(payload.get("threshold", DEFAULT_THRESHOLD))
    top_k = int(payload.get("top_k", DEFAULT_TOP_K))
    exclude_self = bool(payload.get("exclude_source_video", True))

    if not isinstance(video_id, str) or not isinstance(frame, int) or frame < 0:
        raise HTTPException(
            status_code=400, detail="video_id (str) + frame (int >= 0) required"
        )

    video = await session.get(Video, video_id)
    if video is None:
        raise HTTPException(status_code=404, detail="Video not found")
    if not video.fps:
        raise HTTPException(status_code=409, detail="Video missing fps metadata")

    proxy = proxy_path(video.incident_id, video_id)
    if not proxy.exists():
        raise HTTPException(
            status_code=409, detail=f"Proxy missing for {video_id}"
        )

    seconds = float(frame) / float(video.fps)
    img = await asyncio.to_thread(_extract_frame_pil, proxy, seconds)

    if isinstance(bbox, dict) and {"x", "y", "w", "h"}.issubset(bbox):
        try:
            x = max(0.0, min(1.0, float(bbox["x"])))
            y = max(0.0, min(1.0, float(bbox["y"])))
            w = max(0.0, min(1.0 - x, float(bbox["w"])))
            h = max(0.0, min(1.0 - y, float(bbox["h"])))
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=f"bad bbox: {exc}") from exc
        if w > 0.005 and h > 0.005:
            iw, ih = img.size
            img = img.crop(
                (
                    int(x * iw),
                    int(y * ih),
                    int((x + w) * iw),
                    int((y + h) * ih),
                )
            )

    embedding_bytes, encoder_name = await _embed_image(img)
    return await search_embedding_global(
        session,
        query_bytes=embedding_bytes,
        encoder=encoder_name,
        embedding_dim=embedding_dim(encoder_name),
        threshold=threshold,
        top_k=top_k,
        exclude_video_id=video_id if exclude_self else None,
    )


@router.post(
    "/from-detection/{detection_id}",
    response_model=VisualSearchResults,
)
async def search_from_detection(
    detection_id: int,
    threshold: float = DEFAULT_THRESHOLD,
    top_k: int = DEFAULT_TOP_K,
    same_class_only: bool = True,
    exclude_source_video: bool = True,
    session: AsyncSession = Depends(async_session),
) -> VisualSearchResults:
    """Re-embedding free: load the detection's stored embedding and
    nearest-neighbor with it. Used by the People & Things workflow.

    With ``same_class_only=True`` (default), the search is restricted
    to detections of the same YOLO class — a person box won't surface
    a parked car as its top hit just because they share a hue.
    """
    det = await session.get(VideoDetection, detection_id)
    if det is None:
        raise HTTPException(status_code=404, detail="Detection not found")

    classes_filter = (det.class_name,) if same_class_only else None
    return await search_embedding_global(
        session,
        query_bytes=det.embedding,
        encoder=det.encoder,
        embedding_dim=embedding_dim(det.encoder),
        threshold=threshold,
        top_k=top_k,
        exclude_video_id=det.video_id if exclude_source_video else None,
        classes=classes_filter,
        # Re-ID query: only compare against other detections.
        include_frames=False,
        include_detections=True,
    )


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _parse_classes(s: str) -> list[str]:
    return [c.strip() for c in s.split(",") if c.strip()]


def _extract_frame_pil(proxy: Path, seconds: float):
    """Mirror of vision_job._extract_frame_bytes but returns a PIL image."""
    from PIL import Image

    args = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{seconds:.3f}",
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
    res = subprocess.run(args, capture_output=True, timeout=30)
    if res.returncode != 0:
        raise HTTPException(
            status_code=500,
            detail=(
                f"ffmpeg failed (rc={res.returncode}): "
                f"{res.stderr.decode('utf-8', 'replace')[-300:]}"
            ),
        )
    if not res.stdout:
        raise HTTPException(status_code=500, detail="ffmpeg produced no frame data")
    img = Image.open(io.BytesIO(res.stdout))
    img.load()
    if img.mode != "RGB":
        img = img.convert("RGB")
    return img
