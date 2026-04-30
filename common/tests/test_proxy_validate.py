"""Regression: tolerate ffprobe's trailing-comma CSV quirk.

Some ffmpeg builds emit ``651,\n`` instead of ``651\n`` when ``-of csv=p=0``
prints a single ``nb_read_packets`` field — the CSV writer leaves a trailing
separator. ``int("651,")`` raises, which used to mark a perfectly-valid
proxy as ``failed``. Strip trailing commas before parsing.
"""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from video_explorer_common.ingest import proxy_validate
from video_explorer_common.ingest.proxy_validate import (
    ProxyValidationError,
    ffprobe_video_packet_count,
)


def _fake_run(stdout: str, returncode: int = 0, stderr: str = ""):
    def _run(*_args, **_kwargs):
        return subprocess.CompletedProcess(
            args=_args[0] if _args else [],
            returncode=returncode,
            stdout=stdout,
            stderr=stderr,
        )

    return _run


def test_parses_trailing_comma(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(proxy_validate.subprocess, "run", _fake_run("651,\n"))
    assert ffprobe_video_packet_count(Path("/tmp/proxy.mp4")) == 651


def test_parses_plain_integer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(proxy_validate.subprocess, "run", _fake_run("651\n"))
    assert ffprobe_video_packet_count(Path("/tmp/proxy.mp4")) == 651


def test_empty_stdout_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(proxy_validate.subprocess, "run", _fake_run(""))
    with pytest.raises(ProxyValidationError):
        ffprobe_video_packet_count(Path("/tmp/proxy.mp4"))
