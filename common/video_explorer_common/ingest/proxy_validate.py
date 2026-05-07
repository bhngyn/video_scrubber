"""Post-encode validation for proxy.mp4 files.

Some encoders — h264_videotoolbox on Apple Silicon in particular — occasionally
produce a file that muxes without error and looks fine on disk (size > 0,
``+faststart`` moov box present) but has no decodable SPS in the bitstream.
ffprobe spits ``non-existing SPS 32 referenced in buffering period`` /
``missing picture in access unit`` / ``no frame!`` and the browser shows a
black ``<video>`` with no error event.

We catch this by counting decodable video packets after the encode finishes.
Zero packets means the bitstream is unusable even though the container parsed
cleanly. Stdlib-only so the host-side proxy worker
(``scripts/proxy_worker_host.py``) can mirror the same call without taking on
a video_explorer_common dependency.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path


class ProxyValidationError(RuntimeError):
    """Raised when a freshly-encoded proxy fails post-encode validation."""


def _ffprobe_args(path: Path) -> list[str]:
    return [
        "ffprobe",
        "-v", "error",
        "-count_packets",
        "-select_streams", "v:0",
        "-show_entries", "stream=nb_read_packets",
        "-of", "csv=p=0",
        str(path),
    ]


def ffprobe_video_packet_count(path: Path) -> int:
    """Return the number of decodable video packets in ``path``.

    Raises ``ProxyValidationError`` if ffprobe exits non-zero or its output
    can't be parsed as an integer.
    """
    try:
        result = subprocess.run(
            _ffprobe_args(path),
            check=False,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError as exc:
        raise ProxyValidationError(f"ffprobe not on PATH: {exc}") from exc

    if result.returncode != 0:
        tail = (result.stderr or "").strip()[-500:]
        raise ProxyValidationError(
            f"ffprobe rc={result.returncode} on {path}: {tail}"
        )

    out = (result.stdout or "").strip()
    if not out:
        raise ProxyValidationError(
            f"ffprobe returned no nb_read_packets for {path} — "
            "likely no video stream or unreadable file"
        )
    try:
        return int(out.rstrip(",").strip())
    except ValueError as exc:
        raise ProxyValidationError(
            f"ffprobe returned unparseable nb_read_packets={out!r} for {path}"
        ) from exc


def validate_proxy_or_raise(path: Path) -> None:
    """Validate that ``path`` contains decodable video.

    Raises ``ProxyValidationError`` if ffprobe finds zero video packets or
    fails outright. Caller is expected to let the exception propagate so the
    surrounding job is marked ``failed`` with this message.
    """
    n = ffprobe_video_packet_count(path)
    if n == 0:
        raise ProxyValidationError(
            f"proxy encoded but ffprobe found 0 video packets at {path} — "
            "likely missing SPS / corrupt bitstream from h264_videotoolbox; "
            "try the in-container libx264 path"
        )


class SourceValidationError(RuntimeError):
    """Raised when a source file fails pre-flight validation before ingest."""


def probe_source_or_raise(path: Path) -> None:
    """Run a cheap ffprobe pre-flight check on a source file before enqueueing ingest jobs.

    This catches corrupt or non-video files at registration time rather than
    letting them surface as a failed ``probe`` ingest job ~30 s later.

    Raises ``SourceValidationError`` on any failure:
    - ffprobe not on PATH
    - ffprobe exits non-zero (unreadable container, truncated file, etc.)
    - JSON output is missing or unparseable
    - No stream with ``codec_type == "video"`` is found

    Returns ``None`` on success.
    """
    try:
        result = subprocess.run(
            [
                "ffprobe",
                "-v", "error",
                "-print_format", "json",
                "-show_streams",
                "-show_format",
                str(path),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError as exc:
        raise SourceValidationError(f"ffprobe not on PATH: {exc}") from exc

    if result.returncode != 0:
        tail = (result.stderr or "").strip()[-500:]
        raise SourceValidationError(
            f"ffprobe rc={result.returncode} on {path}: {tail}"
        )

    raw = (result.stdout or "").strip()
    if not raw:
        raise SourceValidationError(
            f"ffprobe returned empty output for {path} — "
            "unreadable or empty file"
        )

    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise SourceValidationError(
            f"ffprobe output for {path} is not valid JSON: {exc}"
        ) from exc

    streams = data.get("streams", [])
    if not any(s.get("codec_type") == "video" for s in streams):
        raise SourceValidationError(f"no video stream in {path}")
