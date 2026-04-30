"""Job execution scaffolding.

Each job kind has a ``run(ctx)`` coroutine. The runner builds a ``JobContext``
with everything the job needs (video row, db session, log file handle) and
hands it to the right handler. Handlers update ``ctx.video`` directly; the
runner commits at the end and rolls back on exceptions.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable, IO

from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import JobKind, ProcessingJob, Video


@dataclass
class JobContext:
    job: ProcessingJob
    video: Video
    session: AsyncSession
    log_file: IO[str]
    worker_id: str

    def log(self, msg: str) -> None:
        """Append a line to the job log file."""
        self.log_file.write(msg.rstrip() + "\n")
        self.log_file.flush()

    async def set_progress(self, percent: int) -> None:
        """In-memory progress update on the main job row.

        Use ``flush_progress()`` to push the value to the database without
        committing the rest of the job's transaction.
        """
        self.job.progress = max(0, min(100, percent))

    def set_stage(self, stage: str | None) -> None:
        """In-memory stage update. Surfaces in the UI as a human label
        next to the progress bar (e.g. "decoding", "embedding"). ``None``
        clears the stage. Cheap; only flushed on the next ``flush_progress``.
        """
        if stage is not None:
            stage = stage[:64]
        self.job.stage = stage

    def set_progress_detail(self, detail: str | None) -> None:
        """Optional fine-grained detail under the stage label, e.g.
        ``"312/600 frames"``. Truncated to the column's 128-char limit
        rather than raising — UI strings shouldn't crash a job."""
        if detail is not None:
            detail = detail[:128]
        self.job.progress_detail = detail

    async def flush_progress(self) -> None:
        """Commit just the progress / stage / detail fields via a fresh
        short transaction. Lets ffmpeg-style jobs publish per-frame
        progress to the UI without prematurely committing the main job's
        pending status changes.
        """
        from video_explorer_common.db.session import session_factory

        sf = session_factory()
        async with sf() as s:
            obj = await s.get(ProcessingJob, self.job.id)
            if obj is not None:
                obj.progress = self.job.progress
                obj.stage = self.job.stage
                obj.progress_detail = self.job.progress_detail
                await s.commit()


JobHandler = Callable[[JobContext], Awaitable[None]]


# ffmpeg sometimes emits very long stderr "lines" — progress updates use \r
# rather than \n, and a long-running job can accumulate >64 KiB before the
# next \n. asyncio's StreamReader defaults to a 64 KiB limit, after which
# readline() raises LimitOverrunError. Bump the pipe limit so the common
# case never trips it; read_pipe_line() below also catches the exception
# defensively so a pathological run can't crash the drain task and stall
# the subprocess on a full pipe.
SUBPROCESS_PIPE_LIMIT = 10 * 1024 * 1024  # 10 MiB


async def read_pipe_line(reader: asyncio.StreamReader) -> bytes:
    """Drop-in replacement for ``StreamReader.readline()`` that survives
    LimitOverrunError without losing the buffered bytes.

    Implemented on top of ``readuntil`` rather than ``readline``: the latter
    re-raises LimitOverrunError as a ``ValueError`` and clears the buffer in
    the process, so the stalled drain bytes would be silently dropped.
    ``readuntil`` leaves the buffer intact, letting us drain the over-limit
    chunk via ``read(consumed)`` and return it as one synthetic "line".

    At EOF returns ``b""`` (matching ``readline``'s contract); a partial line
    at EOF is returned in full.
    """
    try:
        return await reader.readuntil(b"\n")
    except asyncio.IncompleteReadError as exc:
        # EOF before a newline. Could be empty (true EOF) or the trailing
        # un-terminated line. Caller treats empty as EOF either way.
        return exc.partial
    except asyncio.LimitOverrunError as exc:
        # Buffer hit the limit before any newline. Drain exactly the bytes
        # that have been scanned so the next call resumes cleanly instead of
        # re-raising on the same prefix.
        return await reader.read(exc.consumed)


_HANDLERS: dict[JobKind, JobHandler] = {}


def register(kind: JobKind):
    def decorator(fn: JobHandler) -> JobHandler:
        _HANDLERS[kind] = fn
        return fn

    return decorator


def get_handler(kind: JobKind) -> JobHandler | None:
    return _HANDLERS.get(kind)


@asynccontextmanager
async def open_job_log(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fh = path.open("a", encoding="utf-8")
    try:
        yield fh
    finally:
        fh.close()


async def stream_subprocess(
    args: list[str],
    *,
    on_stderr_line: Callable[[str], None] | None = None,
) -> tuple[int, str, str]:
    """Run a subprocess, streaming stderr line-by-line.

    Returns ``(returncode, stdout, stderr)``. stderr is fully captured so the
    caller can write it to a log file.
    """
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        limit=SUBPROCESS_PIPE_LIMIT,
    )

    stderr_chunks: list[str] = []

    async def drain_stderr() -> None:
        assert proc.stderr is not None
        while True:
            line = await read_pipe_line(proc.stderr)
            if not line:
                break
            decoded = line.decode("utf-8", errors="replace")
            stderr_chunks.append(decoded)
            if on_stderr_line:
                try:
                    on_stderr_line(decoded.rstrip())
                except Exception:  # noqa: BLE001
                    pass

    async def drain_stdout() -> bytes:
        assert proc.stdout is not None
        return await proc.stdout.read()

    stderr_task = asyncio.create_task(drain_stderr())
    stdout_task = asyncio.create_task(drain_stdout())
    rc = await proc.wait()
    stdout_bytes = await stdout_task
    await stderr_task
    return rc, stdout_bytes.decode("utf-8", errors="replace"), "".join(stderr_chunks)
