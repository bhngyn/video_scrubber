"""In-process ring buffer of recent SSE events, keyed by video_id.

Useful for ``/api/_diag/sse/recent`` so we can see what was emitted without
opening devtools on a remote browser.
"""
from __future__ import annotations

from collections import defaultdict, deque
from datetime import datetime, timezone
from threading import Lock
from typing import Any, Deque

_BUFFERS: defaultdict[str, Deque[dict[str, Any]]] = defaultdict(lambda: deque(maxlen=100))
_LOCK = Lock()


def record(video_id: str, event_type: str, payload: Any) -> None:
    entry = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "type": event_type,
        "payload": payload,
    }
    with _LOCK:
        _BUFFERS[video_id].append(entry)


def recent(video_id: str, n: int = 100) -> list[dict[str, Any]]:
    with _LOCK:
        items = list(_BUFFERS.get(video_id, ()))
    return items[-n:]
