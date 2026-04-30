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

Encoder availability: the backend image may or may not ship torch +
DINOv2. When it doesn't, these endpoints return ``503`` with a clear
"install backend ML deps" message rather than crashing. The host
worker (which always has them) writes the bytes that get queried.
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
from app.services.visual_search import (
    DEFAULT_THRESHOLD,
    DEFAULT_TOP_K,
    MAX_TOP_K,
    search_embedding_global,
)


router = APIRouter(prefix="/visual-search", tags=["visual-search"])


def _ensure_encoder_or_503() -> None:
    if not is_encoder_available():
        raise HTTPException(
            status_code=503,
            detail=(
                "Backend visual search needs torch + Pillow installed. Add "
                "them to backend/requirements.txt and rebuild, or run "
                "`make install-vision-worker` on Apple Silicon and route "
                "queries through the host worker."
            ),
        )


def _embed_pil_image(img) -> tuple[bytes, str]:
    """Embed via the lazy-built encoder. Returns (bytes, encoder_name)."""
    encoder = load_encoder_only()
    return encoder.embed(img), encoder.encoder_name


def _read_uploaded_image(data: bytes):
    from PIL import Image

    try:
        img = Image.open(io.BytesIO(data))
        img.load()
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
    _ensure_encoder_or_503()
    raw = await image.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty upload")
    img = _read_uploaded_image(raw)
    embedding_bytes, encoder_name = await asyncio.to_thread(
        _embed_pil_image, img
    )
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
    _ensure_encoder_or_503()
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

    embedding_bytes, encoder_name = await asyncio.to_thread(
        _embed_pil_image, img
    )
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
