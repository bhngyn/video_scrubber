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

from sasha_common.db.models import JobKind, ProcessingJob, Video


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

    async def flush_progress(self) -> None:
        """Commit just the progress field via a fresh short transaction.

        Lets ffmpeg jobs publish per-frame progress to the UI without
        prematurely committing the main job's pending status changes.
        """
        from sasha_common.db.session import session_factory

        sf = session_factory()
        async with sf() as s:
            obj = await s.get(ProcessingJob, self.job.id)
            if obj is not None:
                obj.progress = self.job.progress
                await s.commit()


JobHandler = Callable[[JobContext], Awaitable[None]]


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
    )

    stderr_chunks: list[str] = []

    async def drain_stderr() -> None:
        assert proc.stderr is not None
        while True:
            line = await proc.stderr.readline()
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
