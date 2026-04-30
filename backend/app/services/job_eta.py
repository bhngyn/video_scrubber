"""Per-JobKind ETA estimator backed by an in-memory rolling completion-time stat.

The worker writes durations to ``ProcessingJob.started_at`` /
``finished_at`` for every completed job; this service reads them on demand
to derive a typical ``seconds_per_percent`` per kind, then exposes:

    estimate_eta_seconds(kind, progress_pct) -> seconds | None

Used by the SSE serializer to attach ``eta_seconds`` to in-flight job
snapshots so the UI can render "~2 min remaining" without each consumer
re-deriving it.

Estimation rules:
- Pull the last ``N=20`` completed jobs of this kind (status='ready' with
  both timestamps non-null).
- Compute median(elapsed_seconds) — robust to one slow outlier.
- ``s_per_pct = median / 100`` — assumes roughly linear progress, which is
  a known lie for some jobs (probe is fast then steady; vision is bursty
  per frame). Acceptable as a UI hint, not a contract.
- Cache the value in-process for ``CACHE_TTL_S`` so we don't requery
  every SSE tick. Invalidated implicitly when the worker restarts.

Safety:
- If we have no completed jobs of this kind, return None (UI shows no ETA).
- If progress is ≥ 100, return 0.
- If progress is 0 (just claimed), return None — a "0% ETA" is wrong because
  median(elapsed) is the *whole* job, not the remaining work.
"""
from __future__ import annotations

import statistics
import time
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import JobKind, JobStatus, ProcessingJob


SAMPLE_LIMIT = 20
CACHE_TTL_S = 30.0


@dataclass
class _CacheEntry:
    seconds_per_percent: float | None
    sampled_n: int
    expires_at: float


_cache: dict[str, _CacheEntry] = {}


def _kind_key(kind: JobKind | str) -> str:
    return kind.value if hasattr(kind, "value") else str(kind)


async def get_seconds_per_percent(
    session: AsyncSession,
    kind: JobKind | str,
) -> tuple[float | None, int]:
    """Median seconds-per-percent for completed jobs of this kind.

    Returns ``(value_or_None, sample_count)``. None when there's no signal.
    Cached in-process for ``CACHE_TTL_S`` to amortise across SSE ticks.
    """
    key = _kind_key(kind)
    now = time.monotonic()
    cached = _cache.get(key)
    if cached is not None and cached.expires_at > now:
        return cached.seconds_per_percent, cached.sampled_n

    res = await session.execute(
        select(ProcessingJob.started_at, ProcessingJob.finished_at)
        .where(ProcessingJob.kind == kind if isinstance(kind, JobKind) else ProcessingJob.kind == JobKind(key))
        .where(ProcessingJob.status == JobStatus.ready)
        .where(ProcessingJob.started_at.is_not(None))
        .where(ProcessingJob.finished_at.is_not(None))
        .order_by(ProcessingJob.finished_at.desc())
        .limit(SAMPLE_LIMIT)
    )
    # SQLite returns DATETIME columns as naive datetimes by default; some
    # rows in legacy databases were written as tz-aware. Normalize both
    # ends to naive UTC before subtracting so we can't trip the
    # offset-naive vs offset-aware comparison TypeError.
    def _naive_utc(dt):
        if dt is None:
            return None
        return dt.replace(tzinfo=None) if dt.tzinfo is not None else dt

    durations = []
    for start, fin in res.all():
        s, f = _naive_utc(start), _naive_utc(fin)
        if s is not None and f is not None and f >= s:
            durations.append((f - s).total_seconds())
    if not durations:
        _cache[key] = _CacheEntry(None, 0, now + CACHE_TTL_S)
        return None, 0

    median_seconds = statistics.median(durations)
    s_per_pct = median_seconds / 100.0
    _cache[key] = _CacheEntry(s_per_pct, len(durations), now + CACHE_TTL_S)
    return s_per_pct, len(durations)


async def estimate_eta_seconds(
    session: AsyncSession,
    kind: JobKind | str,
    progress_pct: int,
) -> int | None:
    """Estimated seconds remaining for an in-flight job at ``progress_pct``.

    Returns None when we have no signal or the progress is too low to
    predict (a 0% ETA based on full-job median is misleading).
    """
    if progress_pct >= 100:
        return 0
    if progress_pct <= 0:
        return None
    s_per_pct, n = await get_seconds_per_percent(session, kind)
    if s_per_pct is None or n == 0:
        return None
    remaining = (100 - progress_pct) * s_per_pct
    # Bucket at 5-second granularity to avoid jittery countdowns in the UI.
    return max(1, int(round(remaining / 5.0) * 5))


def reset_cache_for_tests() -> None:
    """Test-only: clear the in-memory cache."""
    _cache.clear()


__all__ = [
    "estimate_eta_seconds",
    "get_seconds_per_percent",
    "reset_cache_for_tests",
]
