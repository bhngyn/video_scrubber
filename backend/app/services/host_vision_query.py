"""Backend → host vision worker live-query client.

The host worker (``scripts/vision_worker_host.py``) runs natively on the Mac
so it can use the MPS device for embedding. Live crop / image search
queries POST a small image to its ``/embed-image`` endpoint and get back
the raw float32 LE embedding bytes — same byte format as everything else
in the embedding library, so the result is directly comparable.

Why this exists: the backend container would otherwise need ~500 MB of
torch dependencies just to embed query images, and even then would be
stuck on CPU inference inside Docker Desktop's VM. Routing through the
already-warm MPS pipeline is faster *and* keeps the backend image lean.

Endpoints (served by the host worker):
- ``GET  /health``       → ``{"ok": bool, "encoder": str}``. Cheap probe.
- ``POST /embed-image``  → body: image bytes (jpeg or png). Response body
  is raw float32 LE embedding bytes; ``X-Encoder`` header reports which
  encoder produced them.
"""
from __future__ import annotations

import io
import logging
from typing import Optional

import httpx

from video_explorer_common.config import get_settings
from video_explorer_common.vision import DEFAULT_ENCODER


log = logging.getLogger(__name__)


# Short timeouts: the worker is local. If it can't respond within seconds
# something is wrong and we'd rather fall back than hang the request.
_HEALTH_TIMEOUT = 1.5
_EMBED_TIMEOUT = 15.0


def host_query_url() -> str | None:
    settings = get_settings()
    url = settings.vision_host_query_url
    if not url:
        return None
    return url.rstrip("/")


async def host_health() -> tuple[bool, str | None]:
    """Returns ``(active, encoder_name)``. ``active=False`` means either the
    URL is unset, the worker isn't running, or it's not accepting traffic.
    """
    url = host_query_url()
    if not url:
        return False, None
    try:
        async with httpx.AsyncClient(timeout=_HEALTH_TIMEOUT) as c:
            r = await c.get(f"{url}/health")
        if r.status_code != 200:
            return False, None
        body = r.json()
        return bool(body.get("ok")), body.get("encoder")
    except (httpx.HTTPError, ValueError) as exc:
        log.debug("host vision worker health probe failed: %r", exc)
        return False, None


async def embed_via_host(
    image_bytes: bytes,
    *,
    mime: str = "image/jpeg",
) -> Optional[tuple[bytes, str]]:
    """POST raw image bytes; return (embedding_bytes, encoder_name) on
    success, or ``None`` if the host worker isn't reachable.

    Callers handle ``None`` by either falling back to a local encoder or
    raising 503 to the user. We don't raise on transport failure here —
    "host worker unreachable" is a recoverable, expected condition (the
    user just hasn't started it).
    """
    url = host_query_url()
    if not url:
        return None
    try:
        async with httpx.AsyncClient(timeout=_EMBED_TIMEOUT) as c:
            r = await c.post(
                f"{url}/embed-image",
                content=image_bytes,
                headers={"Content-Type": mime},
            )
    except httpx.HTTPError as exc:
        log.debug("host vision worker embed transport failed: %r", exc)
        return None
    if r.status_code != 200:
        log.warning(
            "host vision worker embed returned %s: %s",
            r.status_code,
            r.text[:300],
        )
        return None
    encoder = r.headers.get("X-Encoder") or DEFAULT_ENCODER
    return r.content, encoder


async def launchctl_via_host(
    service: str, action: str
) -> tuple[bool, str]:
    """Ask the host vision worker to ``launchctl`` one of the launchd
    services. Returns ``(ok, message)`` — message is whatever the host
    surfaced (stderr on failure, stdout on success), trimmed for display.

    Why route through the vision worker: the backend is in Docker and
    can't reach ``launchctl`` directly. The vision worker is the one host
    process we already trust to take HTTP from inside the container.
    """
    url = host_query_url()
    if not url:
        return False, "host vision worker URL not configured"
    try:
        async with httpx.AsyncClient(timeout=12.0) as c:
            r = await c.post(
                f"{url}/launchctl",
                json={"service": service, "action": action},
            )
    except httpx.HTTPError as exc:
        return False, f"transport error: {exc!r}"
    try:
        body = r.json()
    except ValueError:
        return False, f"non-JSON response (HTTP {r.status_code})"
    ok = bool(body.get("ok"))
    msg = body.get("stderr") or body.get("stdout") or ""
    return ok, str(msg).strip()[:500]


def pil_image_to_jpeg_bytes(img) -> bytes:
    """Encode a PIL image to JPEG for transport. Quality 95 is plenty —
    the encoder pads + resizes to 518² anyway, so any compression artefact
    smaller than ~3 px is invisible to the model."""
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=95)
    return buf.getvalue()
