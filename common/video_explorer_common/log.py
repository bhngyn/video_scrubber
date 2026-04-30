"""Structured logging shared by backend and worker.

JSON to stdout (so `docker compose logs -f` is filterable with jq) and to a
rotating file under ``data/logs/<container>.log``.

Use ``logger = get_logger(__name__)`` and bind context with structlog's
``bind_contextvars`` so every line in a request/job picks up the same
``request_id`` / ``job_id`` / ``video_id`` / ``incident_id`` automatically.
"""
from __future__ import annotations

import logging
import logging.handlers
import sys
from pathlib import Path
from typing import Any

import structlog
from structlog.contextvars import (
    bind_contextvars,
    clear_contextvars,
    merge_contextvars,
    unbind_contextvars,
)

__all__ = [
    "configure_logging",
    "get_logger",
    "bind_contextvars",
    "unbind_contextvars",
    "clear_contextvars",
]


_CONFIGURED = False


def configure_logging(
    *,
    level: str = "INFO",
    container_role: str = "unknown",
    log_dir: Path | None = None,
    log_file_name: str | None = None,
) -> None:
    """Idempotent. Safe to call once per process at startup."""
    global _CONFIGURED
    if _CONFIGURED:
        return

    log_level = getattr(logging, level.upper(), logging.INFO)

    # stdlib handlers: stdout JSON + rotating file JSON.
    handlers: list[logging.Handler] = []

    stdout_handler = logging.StreamHandler(sys.stdout)
    stdout_handler.setLevel(log_level)
    handlers.append(stdout_handler)

    if log_dir is not None:
        log_dir.mkdir(parents=True, exist_ok=True)
        file_name = log_file_name or f"{container_role}.log"
        file_handler = logging.handlers.RotatingFileHandler(
            log_dir / file_name,
            maxBytes=50 * 1024 * 1024,
            backupCount=5,
            encoding="utf-8",
        )
        file_handler.setLevel(log_level)
        handlers.append(file_handler)

    # The renderer is the *last* processor; structlog will hand the dict to
    # JSONRenderer which produces a JSON line. Both handlers receive the same
    # rendered string.
    formatter = logging.Formatter("%(message)s")
    for h in handlers:
        h.setFormatter(formatter)

    root = logging.getLogger()
    root.handlers.clear()
    for h in handlers:
        root.addHandler(h)
    root.setLevel(log_level)

    # Tame noisy libs. SQLAlchemy emits per-query INFO lines; uvicorn access
    # log duplicates request-id middleware data; watchfiles spams on reload.
    for noisy in ("uvicorn.access", "watchfiles", "sqlalchemy.engine", "sqlalchemy.pool"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    structlog.configure(
        processors=[
            merge_contextvars,
            structlog.contextvars.merge_contextvars,  # bound vars
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            _add_container_role(container_role),
            structlog.processors.StackInfoRenderer(),
            structlog.processors.format_exc_info,
            structlog.processors.JSONRenderer(serializer=_json_dumps),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(log_level),
        context_class=dict,
        logger_factory=structlog.stdlib.LoggerFactory(),
        cache_logger_on_first_use=True,
    )
    _CONFIGURED = True


def get_logger(name: str | None = None) -> structlog.stdlib.BoundLogger:
    return structlog.get_logger(name)


def _add_container_role(role: str):
    def processor(logger: Any, name: str, event_dict: dict) -> dict:
        event_dict.setdefault("container", role)
        return event_dict

    return processor


def _json_dumps(obj: Any, **kwargs: Any) -> str:
    # orjson is faster and handles datetimes/UUIDs natively, but structlog wants
    # a string. Keep stdlib json as fallback to avoid forcing the dep here.
    try:
        import orjson

        return orjson.dumps(obj, default=str).decode("utf-8")
    except ImportError:
        import json

        return json.dumps(obj, default=str)
