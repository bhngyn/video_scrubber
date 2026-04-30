"""Aggregate liveness check across all workers the app depends on.

Surfaces:

- ``docker_worker``  — the in-container analysis pool that handles the
  bulk of ingest (hash, probe, waveforms, thumbs, motion, phash). Detected
  via recent claims on ``processing_jobs``: if a job has been claimed in
  the last 90s, the worker is alive. If no claims and no pending jobs,
  treat as idle-but-alive (we don't know either way, but nothing is
  blocked). Only flag inactive when there's *queued work* but nobody is
  claiming it.

- ``host_vision_worker`` — Apple-Silicon-only host process that handles
  ``vision`` ingest jobs and serves live crop/image search queries via
  its HTTP endpoint. Detected via the ``worker_heartbeats`` table
  (``worker_kind='vision'``), same source as the Settings page.

- ``host_proxy_worker`` (optional) — only flagged when
  ``PROXY_MAX_CONCURRENCY=0`` is set, which means the user has opted into
  the host videotoolbox path. Detected via heartbeat
  ``worker_kind='proxy'``.

Banner UI consumes this; per-worker rows include a one-line how-to-start
hint so the user has an actionable next step without reading docs.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.host_vision_query import launchctl_via_host
from video_explorer_common.config import get_settings
from video_explorer_common.db.models import (
    JobStatus,
    ProcessingJob,
    WorkerHeartbeat,
)
from video_explorer_common.db.session import async_session


router = APIRouter(tags=["workers-status"])


_HEARTBEAT_FRESH_S = 60
# Jobs claimed within this window count as "worker is alive". Larger than
# the heartbeat window because in-container workers don't heartbeat (yet);
# we only have job activity to go on, and a quiet incident might leave the
# pool idle for a while between claims.
_CLAIM_FRESH_S = 90
# How long pending work has to sit unclaimed before we flag the worker as
# stalled. Short enough to feel responsive, long enough to not flag every
# transient gap.
_PENDING_STALL_S = 120


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


async def _heartbeat(session: AsyncSession, kind: str) -> WorkerHeartbeat | None:
    res = await session.execute(
        select(WorkerHeartbeat)
        .where(WorkerHeartbeat.worker_kind == kind)
        .order_by(WorkerHeartbeat.last_seen_at.desc())
        .limit(1)
    )
    return res.scalar_one_or_none()


async def _docker_worker_status(session: AsyncSession) -> dict[str, Any]:
    now = _utcnow()
    # Most recent claim across all jobs gives a free liveness probe.
    last_claim = await session.scalar(
        select(func.max(ProcessingJob.claimed_at))
    )
    last_claim = _aware(last_claim)
    age_s = int((now - last_claim).total_seconds()) if last_claim else None

    # How much pending work is waiting for a claim?
    pending_count = await session.scalar(
        select(func.count(ProcessingJob.id)).where(
            ProcessingJob.status == JobStatus.pending
        )
    ) or 0

    # Pull pending job created_at timestamps and count "stalled" client-side.
    # (SQLite has stored these as naive UTC strings; comparing in Python with
    # tz-awareness is simpler than reasoning about dialect-specific casts.)
    stalled_count = 0
    if pending_count > 0:
        rows = await session.execute(
            select(ProcessingJob.created_at).where(
                ProcessingJob.status == JobStatus.pending
            )
        )
        cutoff = now.timestamp() - _PENDING_STALL_S
        for (created_at,) in rows.all():
            ca = _aware(created_at)
            if ca is not None and ca.timestamp() < cutoff:
                stalled_count += 1

    fresh_claim = age_s is not None and age_s <= _CLAIM_FRESH_S
    queue_idle = pending_count == 0
    # Active iff: recent claim OR queue is empty (nothing to do, nothing
    # is broken). Inactive iff: stalled work and no recent activity.
    active = bool(fresh_claim or queue_idle)

    if fresh_claim:
        evidence = f"Last claim {age_s}s ago"
    elif queue_idle:
        evidence = "Queue is empty (worker idle)"
    elif stalled_count > 0:
        evidence = (
            f"{stalled_count} job(s) pending for ≥{_PENDING_STALL_S}s, "
            "no recent claim"
        )
    elif pending_count > 0:
        evidence = (
            f"{pending_count} job(s) pending; last claim "
            f"{age_s}s ago" if age_s else "no claim history"
        )
    else:
        evidence = "No activity"

    return {
        "kind": "docker_worker",
        "name": "Analysis worker (Docker)",
        "active": active,
        "evidence": evidence,
        "missing_help": (
            "Run `docker compose up -d worker` from the project root."
        ),
        "required_for": ["ingest", "thumbnails", "waveforms", "motion", "phash"],
        "host": None,
        "device": None,
        "encoder": None,
        "last_seen_at": last_claim.isoformat() if last_claim else None,
        "seconds_since_seen": age_s,
        "optional": False,
    }


async def _host_worker_status(
    session: AsyncSession,
    *,
    kind: str,
    display_name: str,
    missing_help: str,
    required_for: list[str],
    optional: bool,
) -> dict[str, Any]:
    hb = await _heartbeat(session, kind)
    if hb is None:
        return {
            "kind": f"host_{kind}_worker",
            "name": display_name,
            "active": False,
            "evidence": "Never seen — worker has not started since DB created",
            "missing_help": missing_help,
            "required_for": required_for,
            "host": None,
            "device": None,
            "encoder": None,
            "last_seen_at": None,
            "seconds_since_seen": None,
            "optional": optional,
        }
    last_seen = _aware(hb.last_seen_at)
    age_s = int((_utcnow() - last_seen).total_seconds()) if last_seen else None
    active = age_s is not None and age_s <= _HEARTBEAT_FRESH_S
    info: dict[str, Any] = {}
    if hb.info:
        try:
            import json

            parsed = json.loads(hb.info)
            if isinstance(parsed, dict):
                info = parsed
        except Exception:  # noqa: BLE001
            pass
    return {
        "kind": f"host_{kind}_worker",
        "name": display_name,
        "active": active,
        "evidence": (
            f"Heartbeat {age_s}s ago" if active else f"Last seen {age_s}s ago"
        ),
        "missing_help": missing_help,
        "required_for": required_for,
        "host": hb.host,
        "device": info.get("device"),
        "encoder": info.get("encoder"),
        "last_seen_at": last_seen.isoformat() if last_seen else None,
        "seconds_since_seen": age_s,
        "optional": optional,
    }


@router.get("/workers/status")
async def get_workers_status(
    session: AsyncSession = Depends(async_session),
) -> dict[str, Any]:
    settings = get_settings()
    workers: list[dict[str, Any]] = []

    workers.append(await _docker_worker_status(session))

    workers.append(
        await _host_worker_status(
            session,
            kind="vision",
            display_name="Vision worker (host MPS)",
            missing_help=(
                "From the project root: `make install-vision-worker` (one "
                "time) then `make vision-worker` (foreground) or "
                "`launchctl start com.video-explorer.vision-worker` "
                "(background)."
            ),
            required_for=[
                "vision ingest",
                "crop / region search",
                "type matching",
                "image upload search",
            ],
            optional=False,
        )
    )

    # Host proxy worker is opt-in: only relevant when the in-container
    # proxy pool is disabled. Otherwise emit it as optional+inactive
    # without making noise.
    proxy_pool_disabled = (
        os.environ.get("PROXY_MAX_CONCURRENCY", "").strip() == "0"
    )
    workers.append(
        await _host_worker_status(
            session,
            kind="proxy",
            display_name="Proxy worker (host videotoolbox)",
            missing_help=(
                "From the project root: `make install-proxy-launchd` (one "
                "time) then `launchctl start com.video-explorer.proxy-worker`."
            ),
            required_for=["proxy encode (Apple Silicon hardware path)"],
            optional=not proxy_pool_disabled,
        )
    )

    any_required_inactive = any(
        not w["active"] and not w["optional"] for w in workers
    )
    return {
        "workers": workers,
        "any_required_inactive": any_required_inactive,
    }


# Settings panel uses these to start/stop/restart launchd-managed host
# workers. Routed through the vision worker's HTTP server (see
# app/services/host_vision_query.py) since it's the only host process the
# backend can reach. Limitation: if the vision worker itself is dead, no
# UI button can resurrect it — falls back to the "make vision-worker"
# instructions in the inactive-state panel.
_CONTROLLABLE_WORKERS = {
    "proxy_worker": "proxy-worker",
    "vision_worker": "vision-worker",
}
_ALLOWED_ACTIONS = {"start", "stop", "restart"}


@router.post("/workers/{kind}/{action}")
async def control_worker(kind: str, action: str) -> dict[str, Any]:
    if kind not in _CONTROLLABLE_WORKERS:
        raise HTTPException(status_code=404, detail=f"Unknown worker {kind!r}")
    if action not in _ALLOWED_ACTIONS:
        raise HTTPException(
            status_code=400, detail=f"Unknown action {action!r}"
        )
    service = _CONTROLLABLE_WORKERS[kind]
    ok, message = await launchctl_via_host(service, action)
    if not ok:
        # 502: the host vision worker either rejected the call or wasn't
        # reachable. Surface the message so the UI can show it instead of
        # a generic failure.
        raise HTTPException(status_code=502, detail=message or "launchctl failed")
    return {"ok": True, "service": service, "action": action, "message": message}
