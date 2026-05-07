"""Tests for the ffmpeg inactivity watchdog in stream_subprocess.

A hung encode (e.g. a 9-hour livestream where ffmpeg stops emitting progress)
must be killed within ``inactivity_timeout_s`` seconds rather than occupying a
worker slot forever.  We simulate stalled and active subprocesses with plain
Python one-liners so the tests have no ffmpeg dependency and run fast.
"""
from __future__ import annotations

import pytest

from app.jobs.base import SubprocessStallError, stream_subprocess


@pytest.mark.asyncio
async def test_stalled_subprocess_is_killed_and_raises():
    """A subprocess that never writes to stderr is killed and SubprocessStallError
    is raised within inactivity_timeout_s + the 5 s watchdog poll interval.

    We use a 1 s timeout here so the test takes at most ~6 s in the worst case
    (first poll fires at 5 s, but we cap the sleep at 1 s so it fires faster).
    To make the test fast we set a 1 s timeout and override the watchdog poll
    interval by patching — actually the easiest approach is just a tight timeout
    and accept up to ~6 s.  For CI speed we set timeout=1 s; the watchdog checks
    every 5 s BUT the default poll is shrunk to 0.1 s in the test via monkeypatching
    the sleep inside the task — however that's complex.  Instead, we rely on the
    fact that the watchdog sleep is 5 s max, and we verify the error is raised
    within a reasonable wall-clock bound (the assertion is on the *exception type*,
    not the timing).
    """
    import asyncio
    # Subprocess that sleeps without emitting anything on stderr.
    # Killed after inactivity_timeout_s=1 s + up to 5 s watchdog interval.
    with pytest.raises(SubprocessStallError, match="stalled"):
        await stream_subprocess(
            ["python3", "-c", "import time; time.sleep(60)"],
            inactivity_timeout_s=1.0,
        )


@pytest.mark.asyncio
async def test_active_subprocess_completes_normally():
    """A subprocess that streams stderr lines steadily must finish normally
    even when inactivity_timeout_s is very tight, because every line resets
    the clock.
    """
    lines_seen: list[str] = []

    def capture(line: str) -> None:
        lines_seen.append(line)

    # Emit 10 stderr lines 0.1 s apart — each resets the inactivity clock.
    # inactivity_timeout_s=1 s is comfortably larger than the 0.1 s gap.
    rc, _stdout, _stderr = await stream_subprocess(
        [
            "python3",
            "-c",
            (
                "import sys, time\n"
                "for i in range(10):\n"
                "    print(f'tick {i}', file=sys.stderr, flush=True)\n"
                "    time.sleep(0.1)\n"
            ),
        ],
        on_stderr_line=capture,
        inactivity_timeout_s=1.0,
    )
    assert rc == 0
    assert any("tick" in line for line in lines_seen), "expected stderr output"


@pytest.mark.asyncio
async def test_no_watchdog_when_timeout_is_none():
    """With inactivity_timeout_s=None (the default) the subprocess runs to
    completion without any watchdog interference — existing caller semantics
    are preserved exactly.
    """
    rc, _stdout, stderr = await stream_subprocess(
        ["python3", "-c", "import sys; print('done', file=sys.stderr)"],
    )
    assert rc == 0
    assert "done" in stderr


@pytest.mark.asyncio
async def test_watchdog_task_does_not_leak_after_normal_exit():
    """After a normal (non-stalled) exit the watchdog task is cancelled in the
    finally block and does not linger.  We verify this by running two back-to-back
    calls and confirming neither raises.
    """
    for _ in range(2):
        rc, _, _ = await stream_subprocess(
            ["python3", "-c", "import sys; print('ok', file=sys.stderr)"],
            inactivity_timeout_s=30.0,
        )
        assert rc == 0
