"""Post-encode proxy validation: a 0-packet proxy must mark the job failed.

The bug we're guarding against: h264_videotoolbox occasionally produces a
proxy.mp4 that muxes cleanly but lacks a decodable SPS. The encode succeeds,
the job is marked ``ready``, the file is 60+ MB on disk — and the browser
silently shows a black frame because no packet decodes.

The validator runs ffprobe on the freshly-written proxy and raises if zero
video packets are decodable. The runner's existing exception-to-failed path
(see worker/app/runner.py:164 — any handler exception is caught and routed
through ``_mark_failed``) takes care of the status flip.

Backend tests don't have ffprobe in their image and don't import worker code,
so we mock ``subprocess.run`` and assert the validator's contract.
"""
from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

import pytest

from video_explorer_common.ingest.proxy_validate import (
    ProxyValidationError,
    SourceValidationError,
    probe_source_or_raise,
    validate_proxy_or_raise,
)


def _fake_run(stdout: str = "", stderr: str = "", returncode: int = 0):
    """Return a callable suitable for monkeypatching subprocess.run."""

    def _run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(
            args=args, returncode=returncode, stdout=stdout, stderr=stderr
        )

    return _run


def test_zero_packet_proxy_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    """ffprobe nb_read_packets=0 → ProxyValidationError.

    This is the exact failure the runner needs to catch so the job is marked
    ``failed`` instead of ``ready``. The error message must mention SPS so an
    operator reading job logs sees the diagnostic, not just "validation
    failed".
    """
    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run",
        _fake_run(stdout="0\n"),
    )
    with pytest.raises(ProxyValidationError) as excinfo:
        validate_proxy_or_raise(Path("/tmp/whatever.mp4"))
    msg = str(excinfo.value)
    assert "0 video packets" in msg
    assert "SPS" in msg


def test_nonzero_packet_proxy_passes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run",
        _fake_run(stdout="4321\n"),
    )
    # Returns None on success; raising here would fail the test.
    validate_proxy_or_raise(Path("/tmp/whatever.mp4"))


def test_ffprobe_failure_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run",
        _fake_run(returncode=1, stderr="moov atom not found\n"),
    )
    with pytest.raises(ProxyValidationError) as excinfo:
        validate_proxy_or_raise(Path("/tmp/whatever.mp4"))
    assert "rc=1" in str(excinfo.value)
    assert "moov atom not found" in str(excinfo.value)


def test_ffprobe_empty_output_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    """ffprobe rc=0 but empty stdout — happens when the input has no v:0
    stream. Treat as a validation failure: a "proxy" with no video stream
    is just as broken as one with zero packets."""
    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run",
        _fake_run(stdout="", stderr=""),
    )
    with pytest.raises(ProxyValidationError) as excinfo:
        validate_proxy_or_raise(Path("/tmp/whatever.mp4"))
    assert "no nb_read_packets" in str(excinfo.value)


def test_ffprobe_missing_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    def _missing(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        raise FileNotFoundError("[Errno 2] No such file or directory: 'ffprobe'")

    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run", _missing
    )
    with pytest.raises(ProxyValidationError) as excinfo:
        validate_proxy_or_raise(Path("/tmp/whatever.mp4"))
    assert "ffprobe not on PATH" in str(excinfo.value)


# ---------------------------------------------------------------------------
# probe_source_or_raise tests
# ---------------------------------------------------------------------------


def test_probe_source_ffprobe_not_on_path(monkeypatch: pytest.MonkeyPatch) -> None:
    """ffprobe not on PATH → SourceValidationError with a recognizable message."""

    def _missing(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        raise FileNotFoundError("[Errno 2] No such file or directory: 'ffprobe'")

    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run", _missing
    )
    with pytest.raises(SourceValidationError) as excinfo:
        probe_source_or_raise(Path("/tmp/source.mp4"))
    assert "ffprobe not on PATH" in str(excinfo.value)


def test_probe_source_nonzero_returncode(monkeypatch: pytest.MonkeyPatch) -> None:
    """Non-zero ffprobe exit code → SourceValidationError containing the stderr tail."""
    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run",
        _fake_run(returncode=1, stderr="moov atom not found"),
    )
    with pytest.raises(SourceValidationError) as excinfo:
        probe_source_or_raise(Path("/tmp/source.mp4"))
    assert "moov atom not found" in str(excinfo.value)


def test_probe_source_no_video_stream(monkeypatch: pytest.MonkeyPatch) -> None:
    """rc=0 but no video stream → SourceValidationError mentioning 'no video stream'."""
    monkeypatch.setattr(
        "video_explorer_common.ingest.proxy_validate.subprocess.run",
        _fake_run(
            returncode=0,
            stdout='{"streams":[{"codec_type":"audio"}],"format":{}}',
        ),
    )
    with pytest.raises(SourceValidationError) as excinfo:
        probe_source_or_raise(Path("/tmp/source.mp4"))
    assert "no video stream" in str(excinfo.value)
