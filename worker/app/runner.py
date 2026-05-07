"""Worker job-claim loop.

Three pools run side-by-side:

* the *analysis* pool (default ``min(cpu//2, 3)``) handles waveform / thumb
  / motion / hash / probe / phash;
* a dedicated *proxy* pool (default 1) handles only ``proxy`` jobs so they
  never sit behind a slow analysis job for a CPU slot;
* a dedicated *vision* pool (default 0 in-container) handles only
  ``vision`` jobs. Default 0 because the host MPS worker
  (``scripts/vision_worker_host.py``) is the supported path on Apple
  Silicon. Set ``VISION_MAX_CONCURRENCY=1`` for the in-container CPU
  fallback (Linux / Intel Mac).

Each loop claims a single ``pending`` job in an atomic UPDATE…RETURNING,
filtered by the pool's kind whitelist.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import socket
import traceback
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import JobKind, JobStatus, ProcessingJob, Video
from video_explorer_common.db.session import session_factory
from video_explorer_common.log import bind_contextvars, clear_contextvars, get_logger
from video_explorer_common.storage import job_log_path, proxy_path

from .jobs import base as jobs_base
from .jobs import hash_job  # noqa: F401  (registers handler)
from .jobs import motion_job  # noqa: F401
from .jobs import phash_job  # noqa: F401
from .jobs import probe_job  # noqa: F401
from .jobs import proxy_job  # noqa: F401
from .jobs import thumbs_job  # noqa: F401
from .jobs import vision_job  # noqa: F401
from .jobs import waveform_job  # noqa: F401


log = get_logger("worker.runner")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _worker_id() -> str:
    return f"{socket.gethostname()}/{os.getpid()}"


# Job-claim SQL. We try to claim one pending row and flip it to processing
# atomically so two workers can't grab the same job. SQLite supports
# ``UPDATE … RETURNING`` since 3.35. Two variants: the proxy pool only claims
# proxy jobs; the analysis pool claims everything else.
#
# Ordering: prefer the earliest-uploaded video so a batch of registrations
# drains in submission order rather than fanning out (every video stuck at
# "Ingesting 8/9" simultaneously). Within one video the kind-priority CASE
# is defensive — the current pipeline never enqueues two derived kinds in a
# way that the priority would matter, but tying ordering to a stable per-kind
# rank keeps behaviour deterministic and matches CLAUDE.md's pipeline order.
# ``scripts/proxy_worker_host.py`` MUST mirror this ordering.
_CLAIM_KIND_PRIORITY_SQL = """
        CASE pj.kind
          WHEN 'hash'           THEN 0
          WHEN 'probe'          THEN 1
          WHEN 'proxy'          THEN 2
          WHEN 'waveform_1s'    THEN 3
          WHEN 'thumbs_1s'      THEN 4
          WHEN 'waveform_100ms' THEN 5
          WHEN 'waveform_10ms'  THEN 6
          WHEN 'thumbs_5f'      THEN 7
          WHEN 'motion'         THEN 8
          WHEN 'phash'          THEN 9
          WHEN 'vision'         THEN 10
          ELSE 99
        END
"""

_CLAIM_PROXY_SQL = text(
    f"""
    UPDATE processing_jobs
       SET status = 'processing',
           attempts = attempts + 1,
           worker_id = :worker_id,
           claimed_at = :now,
           started_at = :now
     WHERE id = (
        SELECT pj.id
          FROM processing_jobs pj
          JOIN videos v ON v.id = pj.video_id
         WHERE pj.status = 'pending'
           AND pj.kind = 'proxy'
           AND pj.attempts < :max_attempts
         ORDER BY v.created_at ASC,
                  {_CLAIM_KIND_PRIORITY_SQL} ASC,
                  pj.id ASC
         LIMIT 1
     )
    RETURNING id
    """
)

_CLAIM_ANALYSIS_SQL = text(
    f"""
    UPDATE processing_jobs
       SET status = 'processing',
           attempts = attempts + 1,
           worker_id = :worker_id,
           claimed_at = :now,
           started_at = :now
     WHERE id = (
        SELECT pj.id
          FROM processing_jobs pj
          JOIN videos v ON v.id = pj.video_id
         WHERE pj.status = 'pending'
           AND pj.kind NOT IN ('proxy', 'vision')
           AND pj.attempts < :max_attempts
         ORDER BY v.created_at ASC,
                  {_CLAIM_KIND_PRIORITY_SQL} ASC,
                  pj.id ASC
         LIMIT 1
     )
    RETURNING id
    """
)


_CLAIM_VISION_SQL = text(
    f"""
    UPDATE processing_jobs
       SET status = 'processing',
           attempts = attempts + 1,
           worker_id = :worker_id,
           claimed_at = :now,
           started_at = :now
     WHERE id = (
        SELECT pj.id
          FROM processing_jobs pj
          JOIN videos v ON v.id = pj.video_id
         WHERE pj.status = 'pending'
           AND pj.kind = 'vision'
           AND pj.attempts < :max_attempts
         ORDER BY v.created_at ASC,
                  {_CLAIM_KIND_PRIORITY_SQL} ASC,
                  pj.id ASC
         LIMIT 1
     )
    RETURNING id
    """
)


# A poison job (e.g. a corrupt source video) used to retry forever because
# the claim SQL had no ceiling on ``attempts``. Five tries is enough to
# absorb transient flakes (worker restart mid-encode, ffmpeg pipe glitches)
# while still letting a genuinely bad input settle into ``failed`` so the
# investigator sees the error in the UI.
MAX_JOB_ATTEMPTS = 5


async def _claim_one(session: AsyncSession, claim_sql) -> int | None:
    res = await session.execute(
        claim_sql,
        {
            "worker_id": _worker_id(),
            "now": _utcnow(),
            "max_attempts": MAX_JOB_ATTEMPTS,
        },
    )
    row = res.first()
    await session.commit()
    return int(row[0]) if row else None


async def _mark_failed(job_id: int, exc: BaseException) -> None:
    """Open a fresh, isolated session and flip the job to failed.

    Never raises. Always logs the outcome so a stuck job is loud, not silent.
    """
    sf = session_factory()
    err_text = f"{type(exc).__name__}: {exc}"[:4000]
    try:
        async with sf() as fresh:
            fresh_job = await fresh.get(ProcessingJob, job_id)
            if fresh_job is None:
                log.warning("mark_failed_job_missing", job_id=job_id, error=err_text)
                return
            fresh_job.status = JobStatus.failed
            fresh_job.error = err_text
            fresh_job.finished_at = _utcnow()
            await fresh.commit()
        log.error("job_failed", job_id=job_id, error=err_text)
    except Exception as inner:  # noqa: BLE001
        log.error("mark_failed_crashed", job_id=job_id, error=str(inner), original=err_text)


async def _run_one(job_id: int) -> None:
    log_path = job_log_path(job_id)
    sf = session_factory()
    bind_contextvars(job_id=job_id)

    try:
        # Phase 1: load the job + video in a short-lived session.
        async with sf() as session:
            job = await session.get(ProcessingJob, job_id)
            if job is None:
                log.warning("claim_missing_job")
                return
            video = await session.get(Video, job.video_id)
            if video is None:
                await _mark_failed(job_id, RuntimeError("video row missing"))
                return
            bind_contextvars(
                video_id=video.id,
                incident_id=video.incident_id,
                job_kind=job.kind.value,
            )
            log.info("job_start", attempts=job.attempts)
            handler = jobs_base.get_handler(job.kind)

        if handler is None:
            await _mark_failed(job_id, RuntimeError(f"no handler for kind {job.kind.value}"))
            return

        # Phase 2: open a long-lived session for the handler, plus the log file.
        try:
            async with jobs_base.open_job_log(log_path) as log_file:
                log_file.write(
                    f"==== job {job_id} kind={job.kind.value} video={video.id} "
                    f"start={_utcnow().isoformat()} worker={_worker_id()} ====\n"
                )
                log_file.flush()

                async with sf() as session:
                    # Re-attach to fresh session.
                    job = await session.get(ProcessingJob, job_id)
                    video = await session.get(Video, job.video_id) if job else None
                    if job is None or video is None:
                        await _mark_failed(job_id, RuntimeError("row vanished mid-run"))
                        return
                    ctx = jobs_base.JobContext(
                        job=job,
                        video=video,
                        session=session,
                        log_file=log_file,
                        worker_id=_worker_id(),
                    )
                    try:
                        await handler(ctx)
                    except asyncio.CancelledError:
                        # Worker is shutting down. Leave the row in
                        # ``processing`` — the boot reconciler will reset it
                        # to ``pending`` on next start. Do NOT mark failed.
                        log.info("job_cancelled_on_shutdown", job_id=job_id)
                        try:
                            await session.rollback()
                        except Exception:  # noqa: BLE001
                            pass
                        raise
                    except BaseException as exc:
                        tb = traceback.format_exc()
                        try:
                            log_file.write(tb)
                            log_file.flush()
                        except OSError:
                            pass
                        try:
                            await session.rollback()
                        except Exception:  # noqa: BLE001
                            pass
                        await _mark_failed(job_id, exc)
                        return

                    # Success path.
                    job.status = JobStatus.ready
                    job.progress = 100
                    job.error = None
                    job.finished_at = _utcnow()
                    try:
                        await session.commit()
                    except Exception as exc:  # noqa: BLE001
                        await _mark_failed(job_id, exc)
                        return
                    log.info("job_ready")
                    try:
                        await _on_job_completed(session, job, video)
                    except Exception as exc:  # noqa: BLE001
                        # Don't fail the original job; it succeeded. Log loudly.
                        log.error("post_completion_hook_failed", error=str(exc))
        except asyncio.CancelledError:
            # Propagate cancellation without touching the job row; the boot
            # reconciler resets stale ``processing`` rows on next start.
            log.info("job_cancelled_outer", job_id=job_id)
            raise
        except BaseException as exc:
            # Last-resort safety net if anything outside the inner try blew up.
            await _mark_failed(job_id, exc)
            return
    finally:
        clear_contextvars()


async def _on_job_completed(session: AsyncSession, job: ProcessingJob, video: Video) -> None:
    """Post-success hook. ``probe`` fans out to the seven derived-asset jobs;
    ``thumbs_1s`` then enqueues ``phash``. Motion is optional input for phash
    (floor-only sampling fallback), so it doesn't gate the enqueue — kind
    priority handles ordering when both motion and phash are pending."""
    if job.kind == JobKind.probe:
        await _enqueue_post_probe(session, video)
    elif job.kind == JobKind.thumbs_1s:
        await _maybe_enqueue_phash(session, video)
    elif job.kind == JobKind.proxy:
        # Vision needs the proxy on disk (frame-extract via ffmpeg) but
        # doesn't depend on phash — enqueue here so it can run in parallel
        # with the analysis pipeline rather than waiting until the very end.
        await _maybe_enqueue_vision(session, video)


_POST_PROBE_KINDS: tuple[JobKind, ...] = (
    JobKind.proxy,
    JobKind.waveform_1s,
    JobKind.thumbs_1s,
    JobKind.waveform_100ms,
    JobKind.waveform_10ms,
    JobKind.thumbs_5f,
    JobKind.motion,
)


async def _maybe_enqueue_vision(session: AsyncSession, video: Video) -> None:
    """Enqueue the ``vision`` job once ``proxy`` is ready.

    Vision needs frame-extracts from the proxy (one ffmpeg-per-sample), so
    proxy=ready is a hard prerequisite. Same atomic INSERT…WHERE NOT EXISTS
    pattern as phash so two triggers (boot backfill + proxy completion
    racing) can't both win and create duplicates.
    """
    res = await session.execute(
        text(
            """
            INSERT INTO processing_jobs
                (video_id, kind, status, progress, attempts, created_at)
            SELECT :v, 'vision', 'pending', 0, 0, :now
             WHERE NOT EXISTS (
                SELECT 1 FROM processing_jobs
                 WHERE video_id = :v AND kind = 'vision'
             )
               AND EXISTS (
                SELECT 1 FROM processing_jobs
                 WHERE video_id = :v
                   AND kind = 'proxy'
                   AND status = 'ready'
               )
            """
        ),
        {"v": video.id, "now": _utcnow()},
    )
    await session.commit()
    if res.rowcount and res.rowcount > 0:
        log.info("vision_enqueued", video_id=video.id)


async def _maybe_enqueue_phash(session: AsyncSession, video: Video) -> None:
    """Enqueue the ``phash`` job once ``thumbs_1s`` is ready.

    ``phash`` requires the thumbs_1s sprite (frame data) and *optionally*
    consumes motion.json (scene boundaries → richer sampling). When motion
    is absent, ``phash_job.run`` falls back to floor-only sampling. So we
    enqueue on thumbs_1s alone; the kind-priority CASE in the claim SQL
    ranks ``motion`` (8) before ``phash`` (9), so when both are pending for
    the same video the worker drains motion first naturally. If motion
    fails or stalls, phash still runs (floor-only) instead of being
    permanently blocked.

    Insert is atomic via ``INSERT ... SELECT ... WHERE NOT EXISTS`` so two
    triggers (e.g. boot backfill + thumbs_1s completion racing) can't both
    win and create duplicate phash rows.
    """
    res = await session.execute(
        text(
            """
            INSERT INTO processing_jobs
                (video_id, kind, status, progress, attempts, created_at)
            SELECT :v, 'phash', 'pending', 0, 0, :now
             WHERE NOT EXISTS (
                SELECT 1 FROM processing_jobs
                 WHERE video_id = :v AND kind = 'phash'
             )
               AND EXISTS (
                SELECT 1 FROM processing_jobs
                 WHERE video_id = :v
                   AND kind = 'thumbs_1s'
                   AND status = 'ready'
               )
            """
        ),
        {"v": video.id, "now": _utcnow()},
    )
    await session.commit()
    if res.rowcount and res.rowcount > 0:
        log.info("phash_enqueued", video_id=video.id)


async def _enqueue_post_probe(session: AsyncSession, video: Video) -> None:
    """After ``probe`` succeeds, fan out the seven derived-asset jobs.

    Order matters for *user experience*, not correctness — coarse tiers first
    so the timeline starts populating sooner. Idempotent: skips kinds already
    present for this video.
    """
    existing = await session.execute(
        text("SELECT kind FROM processing_jobs WHERE video_id=:v"),
        {"v": video.id},
    )
    have = {row[0] for row in existing.all()}

    to_enqueue: list[JobKind] = [k for k in _POST_PROBE_KINDS if k.value not in have]
    for kind in to_enqueue:
        session.add(ProcessingJob(video_id=video.id, kind=kind))
    if to_enqueue:
        await session.commit()
        log.info(
            "post_probe_enqueued",
            video_id=video.id,
            kinds=[k.value for k in to_enqueue],
        )


async def worker_loop(
    loop_id: str,
    semaphore: asyncio.Semaphore,
    claim_sql,
    stop: asyncio.Event,
) -> None:
    """One worker loop. Each pool spawns N of these; ``claim_sql`` decides
    which kinds the loop is allowed to claim."""
    sf = session_factory()
    backoff_s = 0.25
    while not stop.is_set():
        async with sf() as session:
            try:
                job_id = await _claim_one(session, claim_sql)
            except Exception as exc:  # noqa: BLE001
                log.warning("claim_error", error=str(exc), loop=loop_id)
                await asyncio.sleep(min(backoff_s, 5.0))
                backoff_s = min(backoff_s * 2, 5.0)
                continue
        if job_id is None:
            try:
                await asyncio.wait_for(stop.wait(), timeout=0.5)
            except asyncio.TimeoutError:
                pass
            continue
        backoff_s = 0.25
        async with semaphore:
            await _run_one(job_id)


async def reconcile_stale_claims() -> int:
    """Reset jobs left in ``processing`` from a previous worker run.

    A stale claim means: status='processing', worker_id != ours, AND not held
    by the host-side proxy worker. Without this, a worker crash or compose
    restart leaves the job hung forever — nothing will ever flip it back to
    pending. We must NOT reset host-worker claims (worker_id LIKE 'host/%')
    because that worker runs out-of-process and may be mid-encode when this
    container restarts; resetting its claim would let another worker grab the
    same job and produce a corrupted proxy. The host worker has its own
    reconciler scoped to ``host/`` claims via
    ``/api/_internal/host-proxy/reconcile-stale``.
    """
    sf = session_factory()
    async with sf() as session:
        # Two-step: jobs already at MAX_JOB_ATTEMPTS go straight to ``failed``
        # (they'd just be skipped by the claim SQL otherwise and accumulate as
        # phantom pending rows). The rest are reset to pending for retry.
        res_failed = await session.execute(
            text(
                """
                UPDATE processing_jobs
                   SET status = 'failed',
                       error = COALESCE(error, '') || char(10) || 'reconciler: exhausted attempts',
                       finished_at = :now
                 WHERE status = 'processing'
                   AND attempts >= :max_attempts
                   AND (worker_id IS NULL OR worker_id NOT LIKE 'host/%')
                   AND (worker_id IS NULL OR worker_id != :our_worker_id)
                """
            ),
            {
                "our_worker_id": _worker_id(),
                "max_attempts": MAX_JOB_ATTEMPTS,
                "now": _utcnow(),
            },
        )
        res_pending = await session.execute(
            text(
                """
                UPDATE processing_jobs
                   SET status = 'pending',
                       error = COALESCE(error, '') || char(10) || 'reconciled stale claim',
                       worker_id = NULL,
                       claimed_at = NULL,
                       started_at = NULL,
                       finished_at = NULL,
                       progress = 0
                 WHERE status = 'processing'
                   AND attempts < :max_attempts
                   AND (worker_id IS NULL OR worker_id NOT LIKE 'host/%')
                   AND (worker_id IS NULL OR worker_id != :our_worker_id)
                """
            ),
            {
                "our_worker_id": _worker_id(),
                "max_attempts": MAX_JOB_ATTEMPTS,
            },
        )
        await session.commit()
        return (res_pending.rowcount or 0) + (res_failed.rowcount or 0)


async def backfill_vision_jobs() -> int:
    """Enqueue ``vision`` for any video past ``proxy=ready`` that's missing one.

    Same self-heal pattern as ``backfill_phash_jobs``: idempotent via
    ``WHERE NOT EXISTS``, no-op once every eligible video has a vision row,
    safe to run on every boot. Used to onboard pre-existing libraries
    automatically once the host vision worker is enabled.
    """
    sf = session_factory()
    async with sf() as session:
        res = await session.execute(
            text(
                """
                INSERT INTO processing_jobs
                    (video_id, kind, status, progress, attempts, created_at)
                SELECT v.id, 'vision', 'pending', 0, 0, :now
                  FROM videos v
                 WHERE EXISTS (
                        SELECT 1 FROM processing_jobs
                         WHERE video_id = v.id
                           AND kind = 'proxy'
                           AND status = 'ready'
                       )
                   AND NOT EXISTS (
                        SELECT 1 FROM processing_jobs
                         WHERE video_id = v.id
                           AND kind = 'vision'
                       )
                """
            ),
            {"now": _utcnow()},
        )
        await session.commit()
        return res.rowcount or 0


async def backfill_phash_jobs() -> int:
    """Enqueue ``phash`` for any video past ``thumbs_1s=ready`` that's missing one.

    Self-heals two cases without operator action: (a) videos ingested before
    the phash pipeline was wired and (b) videos whose ``motion`` job is stuck
    in ``processing`` (the old enqueue gate required motion=ready). Idempotent
    via ``WHERE NOT EXISTS`` — a no-op once every eligible video has a phash
    row, so it's safe to run on every boot.
    """
    sf = session_factory()
    async with sf() as session:
        res = await session.execute(
            text(
                """
                INSERT INTO processing_jobs
                    (video_id, kind, status, progress, attempts, created_at)
                SELECT v.id, 'phash', 'pending', 0, 0, :now
                  FROM videos v
                 WHERE EXISTS (
                        SELECT 1 FROM processing_jobs
                         WHERE video_id = v.id
                           AND kind = 'thumbs_1s'
                           AND status = 'ready'
                       )
                   AND NOT EXISTS (
                        SELECT 1 FROM processing_jobs
                         WHERE video_id = v.id
                           AND kind = 'phash'
                       )
                """
            ),
            {"now": _utcnow()},
        )
        await session.commit()
        return res.rowcount or 0


def _warn_if_proxy_root_missing() -> None:
    settings = get_settings()
    if settings.proxy_data_root is None:
        return
    root = settings.proxy_data_root_resolved
    if not root.exists() or not root.is_dir():
        log.warning(
            "proxy_data_root_unavailable",
            path=str(root),
            hint="proxy jobs will fail until the drive is mounted; other jobs unaffected",
        )


def _migrate_existing_proxies() -> None:
    """One-shot migration of in-place proxies to an external proxy root.

    Idempotent: skips files already present at the destination, so it's safe
    across worker restarts and partial migrations. Per-file failures are logged
    and non-fatal — the worker must come up regardless.
    """
    settings = get_settings()
    src_root = settings.data_root.resolve()
    dst_root = settings.proxy_data_root_resolved.resolve()
    if src_root == dst_root:
        return
    # Same physical directory via different mount points (the default-mode
    # docker-compose layout, where /proxy-data and /data both bind-mount
    # ./data). Nothing to migrate; don't walk and log spuriously.
    try:
        if src_root.is_dir() and dst_root.is_dir() and os.path.samefile(src_root, dst_root):
            return
    except OSError:
        pass

    legacy_root = src_root / "incidents"
    if not legacy_root.exists():
        return

    moved = 0
    skipped = 0
    failed = 0
    for src in legacy_root.glob("*/derived/*/proxy.mp4"):
        try:
            # incidents/<inc>/derived/<vid>/proxy.mp4
            video_id = src.parent.name
            incident_id = src.parent.parent.parent.name
        except IndexError:
            continue
        target = proxy_path(incident_id, video_id)
        if target == src:
            continue
        if target.exists():
            skipped += 1
            continue
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            staging = target.with_suffix(".mp4.migrating")
            shutil.copy2(src, staging)
            if staging.stat().st_size != src.stat().st_size:
                staging.unlink(missing_ok=True)
                raise RuntimeError("size mismatch after copy")
            os.replace(staging, target)
            os.remove(src)
            moved += 1
        except Exception as exc:
            failed += 1
            log.warning(
                "proxy_migration_failed",
                src=str(src),
                target=str(target),
                error=repr(exc),
            )

    if moved or skipped or failed:
        log.info(
            "proxy_migration_summary",
            moved=moved,
            skipped_already_present=skipped,
            failed=failed,
            src_root=str(src_root),
            dst_root=str(dst_root),
        )


async def run_workers(stop: asyncio.Event) -> None:
    settings = get_settings()
    analysis_n = settings.resolved_concurrency()
    proxy_n = settings.resolved_proxy_concurrency()
    vision_n = settings.resolved_vision_concurrency()
    reset = await reconcile_stale_claims()
    if reset:
        log.info("reconciled_stale_jobs", count=reset)
    backfilled = await backfill_phash_jobs()
    if backfilled:
        log.info("phash_backfilled", count=backfilled)
    vision_backfilled = await backfill_vision_jobs()
    if vision_backfilled:
        log.info("vision_backfilled", count=vision_backfilled)
    _warn_if_proxy_root_missing()
    _migrate_existing_proxies()
    log.info(
        "worker_loops_starting",
        analysis=analysis_n,
        proxy=proxy_n,
        vision=vision_n,
    )
    if analysis_n == 0 and proxy_n == 0 and vision_n == 0:
        log.warning("all_pools_disabled")
    tasks: list[asyncio.Task] = []
    if analysis_n > 0:
        analysis_sem = asyncio.Semaphore(analysis_n)
        for i in range(analysis_n):
            tasks.append(
                asyncio.create_task(
                    worker_loop(f"analysis-{i}", analysis_sem, _CLAIM_ANALYSIS_SQL, stop)
                )
            )
    if proxy_n > 0:
        proxy_sem = asyncio.Semaphore(proxy_n)
        for i in range(proxy_n):
            tasks.append(
                asyncio.create_task(
                    worker_loop(f"proxy-{i}", proxy_sem, _CLAIM_PROXY_SQL, stop)
                )
            )
    if vision_n > 0:
        vision_sem = asyncio.Semaphore(vision_n)
        for i in range(vision_n):
            tasks.append(
                asyncio.create_task(
                    worker_loop(f"vision-{i}", vision_sem, _CLAIM_VISION_SQL, stop)
                )
            )
    # Shutdown grace period: give in-flight jobs up to 30 s to finish after
    # cancellation before we exit hard. CancelledError propagates through any
    # awaiting subprocess read (W1 makes stream_subprocess cancel-aware so
    # proc.kill() fires on cancel), so the window is the subprocess teardown
    # time, not the full job duration.
    _SHUTDOWN_GRACE_SECONDS = 30

    try:
        await stop.wait()
    finally:
        for t in tasks:
            t.cancel()
        if tasks:
            done, pending = await asyncio.wait(
                tasks,
                timeout=_SHUTDOWN_GRACE_SECONDS,
                return_when=asyncio.ALL_COMPLETED,
            )
            if pending:
                log.warning(
                    "worker_shutdown_timeout",
                    still_running=len(pending),
                    grace_seconds=_SHUTDOWN_GRACE_SECONDS,
                )
                for t in pending:
                    t.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
