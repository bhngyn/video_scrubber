"""Filesystem layout helpers.

Per CLAUDE.md:
    data/incidents.db
    data/incidents/<incident_id>/
        originals/<original_filename>
        derived/<video_id>/
            proxy.mp4
            waveform_*.bin
            thumbs_*.jpg
            thumbs_*.json
            motion.json

Originals never modified, never served via HTTP. Derived assets disposable.
"""
from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import quote

from sasha_common.config import get_settings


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
    return incident_dir(incident_id) / "originals"


def derived_dir(incident_id: str, video_id: str) -> Path:
    return incident_dir(incident_id) / "derived" / video_id


def proxy_path(incident_id: str, video_id: str) -> Path:
    return derived_dir(incident_id, video_id) / "proxy.mp4"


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


def public_url_for(path: Path) -> str | None:
    """Return the nginx-public URL for a path under data_root, or None.

    Originals are explicitly *not* exposed; only derived/* gets a URL.
    """
    settings = get_settings()
    try:
        relative = path.resolve().relative_to(settings.data_root.resolve())
    except ValueError:
        return None
    parts = relative.parts
    # Defense-in-depth: never publish originals.
    if "originals" in parts:
        return None
    # Encode each segment so spaces / specials in original_filename round-trip
    # (only relevant under derived/ which uses UUIDs, but be safe).
    encoded = "/".join(quote(p) for p in parts)
    return f"/data/{encoded}"


def ensure_incident_layout(incident_id: str) -> None:
    originals_dir(incident_id).mkdir(parents=True, exist_ok=True)


def ensure_derived_layout(incident_id: str, video_id: str) -> None:
    derived_dir(incident_id, video_id).mkdir(parents=True, exist_ok=True)


def job_log_path(job_id: int) -> Path:
    return get_settings().job_log_dir / f"{job_id}.log"
