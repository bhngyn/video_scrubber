"""Filesystem layout helpers.

Per CLAUDE.md:
    data/incidents.db
    data/originals/<incident_id>/<original_filename>
    data/incidents/<incident_id>/
        derived/<video_id>/
            proxy.mp4
            waveform_*.bin
            thumbs_*.jpg
            thumbs_*.json
            motion.json

Originals live as a top-level peer of incidents/ specifically so the worker
can mount them ``:ro`` (docker-compose.yml). CLAUDE.md hard rule 1: originals
are never modified. Originals are never served via HTTP. Derived assets are
disposable.
"""
from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import quote

from video_explorer_common.config import get_settings


# Filenames that come from the wild (X/Twitter/Facebook archives) contain ":",
# ",", "(", ")", and spaces. They're valid on macOS+Linux, but we sanitise
# anything that's actively dangerous at the filesystem layer (path separators,
# leading dots that hide files, NUL bytes).
_DANGEROUS = re.compile(r"[/\x00]")


def sanitize_original_filename(name: str) -> str:
    """Make a safe filename for the originals/ folder.

    Removes path separators and control bytes; collapses leading dots so the
    file isn't hidden. Preserves spaces and the rest of the original name so
    chain-of-custody is obvious.
    """
    cleaned = _DANGEROUS.sub("_", name).strip()
    cleaned = cleaned.lstrip(".")
    return cleaned or "video"


def incident_dir(incident_id: str) -> Path:
    return get_settings().incidents_dir / incident_id


def originals_dir(incident_id: str) -> Path:
    return get_settings().originals_dir(incident_id)


def derived_dir(incident_id: str, video_id: str) -> Path:
    return incident_dir(incident_id) / "derived" / video_id


def proxy_dir(incident_id: str, video_id: str) -> Path:
    # Mirrors derived_dir's shape under proxy_data_root_resolved so the
    # on-disk layout is identical whether proxies are local or external.
    return (
        get_settings().proxy_incidents_dir / incident_id / "derived" / video_id
    )


def proxy_path(incident_id: str, video_id: str) -> Path:
    return proxy_dir(incident_id, video_id) / "proxy.mp4"


def waveform_path(incident_id: str, video_id: str, resolution: str) -> Path:
    """resolution: '10ms' | '100ms' | '1s' (matches JobKind.waveform_*)."""
    return derived_dir(incident_id, video_id) / f"waveform_{resolution}.bin"


def thumbs_sprite_path(incident_id: str, video_id: str, resolution: str) -> Path:
    """resolution: '1s' | '5f'."""
    return derived_dir(incident_id, video_id) / f"thumbs_{resolution}.jpg"


def thumbs_manifest_path(incident_id: str, video_id: str, resolution: str) -> Path:
    return derived_dir(incident_id, video_id) / f"thumbs_{resolution}.json"


def motion_path(incident_id: str, video_id: str) -> Path:
    return derived_dir(incident_id, video_id) / "motion.json"


def phashes_path(incident_id: str, video_id: str) -> Path:
    return derived_dir(incident_id, video_id) / "phashes.json"


def detections_path(incident_id: str, video_id: str) -> Path:
    """JSON sidecar mirror of the ``video_detections`` rows for a video.

    Useful for human inspection (`jq`) and as a recovery surface when the
    DB is rebuilt — the worker re-ingests rather than reconstructing from
    JSON, so this is purely diagnostic.
    """
    return derived_dir(incident_id, video_id) / "detections.json"


def embeddings_path(incident_id: str, video_id: str) -> Path:
    """Raw little-endian float32 dump of frame embeddings.

    Same contract as ``detections_path``: parallels DB rows, written by
    the vision job for inspection / rebuild safety, never read back by
    the running app.
    """
    return derived_dir(incident_id, video_id) / "embeddings.bin"


def public_url_for(path: Path) -> str | None:
    """Return the nginx-public URL for a path under data_root, or None.

    Originals are explicitly *not* exposed; only derived/* gets a URL.
    Proxies may live under ``proxy_data_root`` (external drive); when they do,
    they're served at ``/proxy-data/...`` instead of ``/data/...``.
    """
    settings = get_settings()
    resolved = path.resolve()

    # Defense-in-depth: originals live at data_root/originals/* and are
    # explicitly never URL-exposed.
    try:
        resolved.relative_to(settings.originals_root.resolve())
        return None
    except ValueError:
        pass

    try:
        relative = resolved.relative_to(settings.data_root.resolve())
        parts = relative.parts
        # Belt-and-braces: even within data_root, never publish anything
        # under an ``originals`` segment (legacy paths if any).
        if "originals" in parts:
            return None
        encoded = "/".join(quote(p) for p in parts)
        return f"/data/{encoded}"
    except ValueError:
        pass

    # Proxy-data root only matters when distinct from data_root; if equal we
    # already returned above.
    proxy_root = settings.proxy_data_root_resolved.resolve()
    if proxy_root != settings.data_root.resolve():
        try:
            relative = resolved.relative_to(proxy_root)
            encoded = "/".join(quote(p) for p in relative.parts)
            return f"/proxy-data/{encoded}"
        except ValueError:
            pass

    return None


def ensure_incident_layout(incident_id: str) -> None:
    originals_dir(incident_id).mkdir(parents=True, exist_ok=True)


def ensure_derived_layout(incident_id: str, video_id: str) -> None:
    derived_dir(incident_id, video_id).mkdir(parents=True, exist_ok=True)


def ensure_proxy_layout(incident_id: str, video_id: str) -> None:
    proxy_dir(incident_id, video_id).mkdir(parents=True, exist_ok=True)


def job_log_path(job_id: int) -> Path:
    return get_settings().job_log_dir / f"{job_id}.log"
