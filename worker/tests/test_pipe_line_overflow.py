"""Regression: read_pipe_line() must survive LimitOverrunError.

ffmpeg progress chunks use ``\\r`` instead of ``\\n``; with a long-running job
they can exceed asyncio's StreamReader buffer with no newline in sight, which
defaults to a hard 64 KiB. We saw this strand a worker drain task with
``LimitOverrunError: Separator is not found, and chunk exceed the limit`` on
2026-04-29; the unread stderr eventually filled the pipe and made ffmpeg
block on write.

These tests use a tiny limit so we can reproduce the failure without writing
megabytes of fixture data — the failure mode is purely about
"buffer full, no separator," not the absolute byte count.
"""
from __future__ import annotations

import asyncio

import pytest

from app.jobs.base import read_pipe_line


async def _reader_with_limit(payload: bytes, limit: int) -> asyncio.StreamReader:
    reader = asyncio.StreamReader(limit=limit)
    reader.feed_data(payload)
    reader.feed_eof()
    return reader


@pytest.mark.asyncio
async def test_returns_buffered_bytes_when_no_separator_in_window():
    # 200 bytes with no newline anywhere; limit forces an overrun.
    reader = await _reader_with_limit(b"x" * 200, limit=64)
    chunk = await read_pipe_line(reader)
    assert chunk  # did not raise; got something
    # Subsequent reads drain the rest until EOF without raising.
    drained = b""
    while True:
        more = await read_pipe_line(reader)
        if not more:
            break
        drained += more
    assert chunk + drained == b"x" * 200


@pytest.mark.asyncio
async def test_continues_after_overflow_with_normal_line():
    # 200 bytes of garbage, then a clean "ok\n" line. After surviving the
    # overflow we should still get the trailing line on the next call.
    reader = await _reader_with_limit(b"x" * 200 + b"ok\n", limit=64)
    seen = b""
    while True:
        chunk = await read_pipe_line(reader)
        if not chunk:
            break
        seen += chunk
    assert seen.endswith(b"ok\n")


@pytest.mark.asyncio
async def test_normal_lines_unaffected():
    # No overflow path involved — sanity check we haven't broken the fast path.
    reader = await _reader_with_limit(b"a\nb\nc\n", limit=1024)
    out = []
    while True:
        chunk = await read_pipe_line(reader)
        if not chunk:
            break
        out.append(chunk)
    assert out == [b"a\n", b"b\n", b"c\n"]
