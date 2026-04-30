"""Worker entry. Boots the job-claim loops + a heartbeat."""
from __future__ import annotations

import asyncio
import os
import signal

from video_explorer_common.config import get_settings
from video_explorer_common.db.session import get_engine
from video_explorer_common.log import configure_logging, get_logger

from app.runner import run_workers


async def heartbeat_loop(log, stop: asyncio.Event) -> None:
    while not stop.is_set():
        log.info("worker_heartbeat", pid=os.getpid())
        try:
            await asyncio.wait_for(stop.wait(), timeout=30)
        except asyncio.TimeoutError:
            continue


async def main() -> None:
    settings = get_settings()
    configure_logging(
        level=settings.log_level,
        container_role=settings.container_role,
        log_dir=settings.log_dir,
    )
    log = get_logger("worker.startup")

    settings.data_root.mkdir(parents=True, exist_ok=True)
    settings.log_dir.mkdir(parents=True, exist_ok=True)
    settings.job_log_dir.mkdir(parents=True, exist_ok=True)
    settings.incidents_dir.mkdir(parents=True, exist_ok=True)

    get_engine()
    log.info(
        "worker_started",
        max_concurrency=settings.resolved_concurrency(),
        proxy_concurrency=settings.resolved_proxy_concurrency(),
        proxy_x264_preset=settings.proxy_x264_preset,
        data_root=str(settings.data_root),
        proxy_data_root=str(settings.proxy_data_root_resolved),
    )

    stop = asyncio.Event()

    def _on_signal() -> None:
        log.info("worker_shutdown_requested")
        stop.set()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, _on_signal)

    hb = asyncio.create_task(heartbeat_loop(log, stop))
    workers = asyncio.create_task(run_workers(stop))

    def _on_task_done(t: asyncio.Task) -> None:
        if t.cancelled():
            return
        exc = t.exception()
        if exc is not None:
            log.error("background_task_crashed", task=t.get_name(), error=repr(exc))
            stop.set()

    hb.add_done_callback(_on_task_done)
    workers.add_done_callback(_on_task_done)

    await stop.wait()
    hb.cancel()
    workers.cancel()
    for t in (hb, workers):
        try:
            await t
        except asyncio.CancelledError:
            pass
    log.info("worker_stopped")


if __name__ == "__main__":
    asyncio.run(main())
