#!/usr/bin/env python3
"""Host-side proxy worker for Apple Silicon.

Runs natively on macOS so it can use ``h264_videotoolbox`` (the M-series
Media Engine), which is unreachable from inside Docker Desktop's Linux VM.
Talks HTTP to the backend's ``/api/_internal/host-proxy/*`` endpoints to
claim and complete proxy jobs; never opens the SQLite DB directly.

Why HTTP and not SQLite directly: on macOS+Docker Desktop, SQLite's WAL
locking does not propagate cleanly across the virtiofs boundary between
the host and the Linux VM. Two writers (container worker on the Linux
side and this script on the macOS side) corrupted the database in
practice. The backend is now the sole DB writer; this script just claims
work and reports results.

Pair with ``PROXY_MAX_CONCURRENCY=0`` in .env so the container's proxy
pool stays empty and doesn't race this process for the same jobs.

Stdlib only by design — no venv required, no pip install. Run from the
repo root via ``make proxy-worker`` (foreground) or ``make install-proxy-launchd``
(background, auto-start on login).

Env (all optional):
  DATA_ROOT          Absolute host path of the data dir. Default: <repo>/data.
  PROXY_DATA_ROOT    Absolute host path for proxy.mp4 files (e.g. an external
                     drive). Default: same as DATA_ROOT.
  BACKEND_URL        Base URL of the Video Explorer backend. Default http://127.0.0.1:7777.
  PROXY_VT_QUALITY   videotoolbox quality 1-100, higher = better. Default 60
                     (~comparable to libx264 CRF 23 at 720p).
  POLL_INTERVAL      Seconds between empty-claim polls. Default 1.0.

The endpoint contract this script speaks to lives in
``backend/app/api/host_proxy.py``. If those endpoints change, update the
calls below.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

CONTAINER_DATA_ROOT = Path("/data")
SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_DATA_ROOT = (REPO_ROOT / "data").resolve()

DATA_ROOT = Path(os.environ.get("DATA_ROOT") or DEFAULT_DATA_ROOT).resolve()
# Optional separate root for the proxy.mp4 output. When unset, proxies live
# next to the other derived assets under DATA_ROOT. When set (typically to an
# external drive), only the proxy file moves; originals/DB stay under DATA_ROOT.
# IMPORTANT: this env var must be the *host* path, e.g.
# /Volumes/MyDrive/video-explorer-proxies. Inside the container the same name is set to
# /proxy-data, but this script is host-side and reads the host value directly.
_PROXY_DATA_ROOT_ENV = os.environ.get("PROXY_DATA_ROOT")
PROXY_DATA_ROOT = (
    Path(_PROXY_DATA_ROOT_ENV).resolve() if _PROXY_DATA_ROOT_ENV else DATA_ROOT
)
BACKEND_URL = os.environ.get("BACKEND_URL", "http://127.0.0.1:7777").rstrip("/")
QUALITY = os.environ.get("PROXY_VT_QUALITY", "60")
POLL_INTERVAL = float(os.environ.get("POLL_INTERVAL", "1.0"))
HTTP_TIMEOUT = float(os.environ.get("HTTP_TIMEOUT", "10.0"))

WORKER_ID = f"host/{socket.gethostname()}/{os.getpid()}"
WORKER_ID_PREFIX = "host/"
PROGRESS_FLUSH_S = 1.0
_OUT_TIME_RE = re.compile(rb"out_time_ms=(\d+)")

_stop = False


@dataclass
class ClaimedJob:
    job_id: int
    video_id: str
    incident_id: str
    original_path: str
    duration_s: float


def _on_signal(signum: int, _frame: object) -> None:
    global _stop
    _stop = True
    print(
        f"[host-proxy] received signal {signum}, stopping after current job",
        flush=True,
    )


signal.signal(signal.SIGINT, _on_signal)
signal.signal(signal.SIGTERM, _on_signal)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _to_host_path(stored: str) -> Path:
    """Rewrite a stored container path ('/data/...') through DATA_ROOT.

    Paths in the DB were written by the container, so they begin with the
    container's data_root ('/data'). On the host that prefix doesn't exist;
    swap it for the host's DATA_ROOT.
    """
    p = Path(stored)
    if p.is_absolute():
        try:
            rel = p.relative_to(CONTAINER_DATA_ROOT)
            return DATA_ROOT / rel
        except ValueError:
            pass
    return p


# ---------------------------------------------------------------------------
# HTTP client. Stdlib only — no requests/httpx.
# ---------------------------------------------------------------------------


class BackendError(RuntimeError):
    """The backend returned a non-2xx response or was unreachable."""


# Alembic revision this script was tested against. Compared to /api/version on
# startup; a mismatch logs a loud warning so a stale launchd worker doesn't
# silently break after a migration lands. Bump whenever a backend migration
# changes a column or endpoint shape that this script reads.
EXPECTED_SCHEMA_REV = "0011_marker_category_fk"


def _get(path: str) -> tuple[int, bytes]:
    url = f"{BACKEND_URL}{path}"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        try:
            payload = e.read()
        except Exception:  # noqa: BLE001
            payload = b""
        raise BackendError(f"HTTP {e.code} from {path}: {payload[:300]!r}") from e
    except urllib.error.URLError as e:
        raise BackendError(f"unreachable {url}: {e.reason}") from e
    except (TimeoutError, OSError) as e:
        raise BackendError(f"network error on {path}: {e}") from e


def _post(path: str, body: dict | None = None) -> tuple[int, bytes]:
    url = f"{BACKEND_URL}{path}"
    data = json.dumps(body or {}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        # Read body for diagnostics; surface as BackendError.
        try:
            payload = e.read()
        except Exception:  # noqa: BLE001
            payload = b""
        raise BackendError(f"HTTP {e.code} from {path}: {payload[:300]!r}") from e
    except urllib.error.URLError as e:
        raise BackendError(f"unreachable {url}: {e.reason}") from e
    except (TimeoutError, OSError) as e:
        # urllib raises socket-level errors (incl. read timeouts on Python
        # 3.12+) directly without wrapping them in URLError. Treat them
        # the same as a transient backend hiccup so the main loop can retry.
        raise BackendError(f"network error on {path}: {e}") from e


# Backoff schedule for finalizer calls (mark_ready / mark_failed). The work is
# already on disk by the time we get here, so the *only* state still to commit
# is the DB row. A backend blip mid-finalize would otherwise strand the job in
# `processing` forever (see "reconciler skips host/% claims" in
# backend/app/api/host_proxy.py).
_FINALIZE_BACKOFF_S = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)


def _retry_finalize(label: str, fn, *args) -> None:
    last: BackendError | None = None
    for i, sleep_s in enumerate((0.0,) + _FINALIZE_BACKOFF_S):
        if sleep_s:
            # Honor SIGTERM during retry sleeps.
            slept = 0.0
            while slept < sleep_s and not _stop:
                step = min(0.5, sleep_s - slept)
                time.sleep(step)
                slept += step
            if _stop:
                break
        try:
            fn(*args)
            if i:
                print(f"[host-proxy] {label} succeeded on retry {i}", flush=True)
            return
        except BackendError as exc:
            last = exc
            print(
                f"[host-proxy] {label} attempt {i + 1} failed: {exc}",
                flush=True,
            )
    raise last if last else BackendError(f"{label} exhausted retries")


def _reconcile_stale() -> int:
    status, body = _post(
        "/api/_internal/host-proxy/reconcile-stale",
        {"worker_id_prefix": WORKER_ID_PREFIX},
    )
    if status != 200:
        raise BackendError(f"reconcile-stale: HTTP {status}")
    return int(json.loads(body).get("reset", 0))


def _claim() -> ClaimedJob | None:
    status, body = _post(
        "/api/_internal/host-proxy/claim", {"worker_id": WORKER_ID}
    )
    if status == 204 or not body:
        return None
    if status != 200:
        raise BackendError(f"claim: HTTP {status}")
    payload = json.loads(body)
    return ClaimedJob(
        job_id=int(payload["job_id"]),
        video_id=payload["video_id"],
        incident_id=payload["incident_id"],
        original_path=payload["original_path"],
        duration_s=float(payload.get("duration_seconds", 0.0)),
    )


def _set_progress(job_id: int, pct: int) -> None:
    _post(
        f"/api/_internal/host-proxy/jobs/{job_id}/progress",
        {"progress": pct},
    )


def _mark_ready(job_id: int) -> None:
    _post(f"/api/_internal/host-proxy/jobs/{job_id}/ready")


def _mark_failed(job_id: int, error: str) -> None:
    _post(
        f"/api/_internal/host-proxy/jobs/{job_id}/failed",
        {"error": error[:4000]},
    )


# ---------------------------------------------------------------------------
# ffmpeg execution. Identical to the prior version.
# ---------------------------------------------------------------------------


def _derived_dir(incident_id: str, video_id: str) -> Path:
    # Proxy output dir, possibly on an external drive when PROXY_DATA_ROOT is
    # set. Mirrors the on-disk shape of derived/ under DATA_ROOT so the layout
    # is identical whether proxies are local or external.
    d = PROXY_DATA_ROOT / "incidents" / incident_id / "derived" / video_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def _job_log_path(job_id: int) -> Path:
    p = DATA_ROOT / "logs" / "jobs" / f"{job_id}.log"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _ffprobe_video_packet_count(path: Path) -> int:
    """Count decodable video packets in ``path`` via ffprobe.

    Mirrors ``video_explorer_common.ingest.proxy_validate.ffprobe_video_packet_count``;
    duplicated here because this script is stdlib-only by design and can't
    import from video_explorer_common. Keep the two in sync.
    """
    args = [
        "ffprobe",
        "-v", "error",
        "-count_packets",
        "-select_streams", "v:0",
        "-show_entries", "stream=nb_read_packets",
        "-of", "csv=p=0",
        str(path),
    ]
    result = subprocess.run(args, check=False, capture_output=True, text=True)
    if result.returncode != 0:
        tail = (result.stderr or "").strip()[-500:]
        raise RuntimeError(f"ffprobe rc={result.returncode} on {path}: {tail}")
    out = (result.stdout or "").strip()
    if not out:
        raise RuntimeError(
            f"ffprobe returned no nb_read_packets for {path} — "
            "likely no video stream or unreadable file"
        )
    try:
        return int(out.rstrip(",").strip())
    except ValueError as exc:
        raise RuntimeError(
            f"ffprobe returned unparseable nb_read_packets={out!r} for {path}"
        ) from exc


def _validate_proxy_or_raise(path: Path) -> None:
    """Raise if ``path`` is missing a decodable video bitstream.

    h264_videotoolbox occasionally emits files that mux without error but
    have no decodable SPS — the browser shows a black ``<video>`` with no
    error event. Catch that here so the job is marked failed instead of
    silently ready.
    """
    n = _ffprobe_video_packet_count(path)
    if n == 0:
        raise RuntimeError(
            f"proxy encoded but ffprobe found 0 video packets at {path} — "
            "likely missing SPS / corrupt bitstream from h264_videotoolbox; "
            "try the in-container libx264 path"
        )


def _ffmpeg_args(src: Path, dst_partial: Path) -> list[str]:
    return [
        "ffmpeg", "-hide_banner", "-y",
        "-i", str(src),
        "-c:v", "h264_videotoolbox",
        "-profile:v", "main",
        "-q:v", QUALITY,
        # Fall back to videotoolbox software path if hardware is unavailable
        # (e.g., running in a Mac VM). Better than failing the job outright.
        "-allow_sw", "1",
        "-g", "1", "-keyint_min", "1",
        "-vf", "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-c:a", "aac", "-b:a", "128k",
        "-vsync", "cfr",
        "-movflags", "+faststart",
        "-progress", "pipe:2", "-nostats",
        str(dst_partial),
    ]


def _run_proxy(job: ClaimedJob) -> None:
    derived = _derived_dir(job.incident_id, job.video_id)
    target = derived / "proxy.mp4"
    target_partial = derived / "proxy.partial.mp4"
    src = _to_host_path(job.original_path)
    if not src.exists():
        raise RuntimeError(f"original not found at host path {src}")

    log_path = _job_log_path(job.job_id)
    args = _ffmpeg_args(src, target_partial)

    with log_path.open("a", encoding="utf-8") as logf:
        logf.write(
            f"==== job {job.job_id} kind=proxy video={job.video_id} "
            f"start={_now_iso()} worker={WORKER_ID} encoder=h264_videotoolbox ====\n"
        )
        logf.write("proxy: " + " ".join(args) + "\n")
        logf.flush()

        proc = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        last_pct = 0
        last_flush = time.monotonic()
        assert proc.stderr is not None
        for raw in proc.stderr:
            try:
                logf.write(raw.decode("utf-8", errors="replace"))
            except OSError:
                pass
            m = _OUT_TIME_RE.search(raw)
            if m and job.duration_s > 0:
                cur_s = int(m.group(1)) / 1_000_000
                pct = max(0, min(99, int(cur_s / job.duration_s * 100)))
                now = time.monotonic()
                if pct != last_pct and now - last_flush >= PROGRESS_FLUSH_S:
                    last_pct = pct
                    last_flush = now
                    try:
                        _set_progress(job.job_id, pct)
                    except BackendError as exc:
                        # Progress is best-effort; log and keep encoding.
                        logf.write(f"progress update failed: {exc}\n")
        rc = proc.wait()
        logf.flush()

        if rc != 0:
            try:
                target_partial.unlink(missing_ok=True)
            except OSError:
                pass
            raise RuntimeError(f"ffmpeg rc={rc}")
        target_partial.replace(target)
        size = target.stat().st_size
        logf.write(f"proxy: wrote {target} ({size} bytes)\n")

        # Post-encode validation. h264_videotoolbox can mux a file with no
        # decodable SPS; raising here flips the job to failed and the UI's
        # "Re-encode proxy" button can route a retry through the libx264
        # path. See video_explorer_common.ingest.proxy_validate.
        _validate_proxy_or_raise(target)
        logf.write(f"proxy: validated decodable video packets in {target}\n")


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------


def main() -> int:
    if shutil.which("ffmpeg") is None:
        print(
            "[host-proxy] ffmpeg not on PATH. Run: brew install ffmpeg",
            file=sys.stderr,
        )
        return 2
    print(f"[host-proxy] worker_id={WORKER_ID}", flush=True)
    print(f"[host-proxy] data_root={DATA_ROOT}", flush=True)
    print(f"[host-proxy] proxy_data_root={PROXY_DATA_ROOT}", flush=True)
    print(f"[host-proxy] backend_url={BACKEND_URL}", flush=True)
    print(f"[host-proxy] vt_quality={QUALITY}", flush=True)
    print(f"[host-proxy] expected_schema_rev={EXPECTED_SCHEMA_REV}", flush=True)

    # Schema-drift check. Try once at startup; warn (don't exit) on mismatch
    # so a slightly-out-of-date worker can still drain the queue. Pure log
    # for now — fail-fast can be added if we see drift in practice.
    while not _stop:
        try:
            status, body = _get("/api/version")
            if status == 200:
                payload = json.loads(body.decode("utf-8"))
                live = payload.get("schema_rev")
                expected = payload.get("expected_schema_rev", EXPECTED_SCHEMA_REV)
                if live and live != EXPECTED_SCHEMA_REV:
                    print(
                        f"[host-proxy] SCHEMA-DRIFT: backend live_rev={live} "
                        f"expected_rev={EXPECTED_SCHEMA_REV} "
                        f"backend_expected={expected} — "
                        "the host worker may be out of date; "
                        "rerun `make install-proxy-launchd` after pulling the latest tree.",
                        file=sys.stderr,
                        flush=True,
                    )
            break
        except BackendError as exc:
            print(
                f"[host-proxy] backend not ready for version check ({exc}); "
                "retrying in 2s",
                flush=True,
            )
            time.sleep(2)
    if PROXY_DATA_ROOT != DATA_ROOT and not PROXY_DATA_ROOT.is_dir():
        print(
            f"[host-proxy] WARNING: proxy_data_root={PROXY_DATA_ROOT} is not a "
            "directory. Proxy jobs will fail until the drive is mounted.",
            flush=True,
        )

    # Reconcile any stale claims left from a previous run. If the backend is
    # not yet up, retry until it is — startup races with `docker compose up`
    # are normal.
    while not _stop:
        try:
            reset = _reconcile_stale()
            if reset:
                print(
                    f"[host-proxy] reconciled {reset} stale claim(s)",
                    flush=True,
                )
            break
        except BackendError as exc:
            print(
                f"[host-proxy] backend not ready ({exc}); retrying in 2s",
                flush=True,
            )
            time.sleep(2.0)
    if _stop:
        return 0

    idle_logged = False
    while not _stop:
        try:
            job = _claim()
        except BackendError as exc:
            print(f"[host-proxy] claim error: {exc}", flush=True)
            time.sleep(2.0)
            continue

        if job is None:
            if not idle_logged:
                print("[host-proxy] idle, waiting for proxy jobs", flush=True)
                idle_logged = True
            time.sleep(POLL_INTERVAL)
            continue
        idle_logged = False
        print(
            f"[host-proxy] job {job.job_id}: video={job.video_id} "
            f"src={job.original_path}",
            flush=True,
        )
        t0 = time.monotonic()
        try:
            _run_proxy(job)
        except Exception as exc:  # noqa: BLE001
            err = f"{type(exc).__name__}: {exc}"
            print(f"[host-proxy] job {job.job_id} FAILED: {err}", flush=True)
            try:
                _retry_finalize(
                    f"mark_failed job {job.job_id}",
                    _mark_failed, job.job_id, err,
                )
            except BackendError as inner:
                print(
                    f"[host-proxy] mark_failed gave up; job {job.job_id} "
                    f"is stuck in 'processing' until next host-worker "
                    f"restart reconciles it: {inner}",
                    flush=True,
                )
            continue
        elapsed = time.monotonic() - t0
        try:
            _retry_finalize(
                f"mark_ready job {job.job_id}", _mark_ready, job.job_id,
            )
        except BackendError as exc:
            # Encode is on disk and validated, but the DB row never flipped
            # to ready. Escalate to mark_failed so the row leaves
            # `processing`; a future requeue will re-run the encode (fast,
            # since the file already exists and just gets overwritten).
            err = f"mark_ready exhausted retries: {exc}"
            print(f"[host-proxy] {err}; escalating to mark_failed", flush=True)
            try:
                _retry_finalize(
                    f"mark_failed (escalated) job {job.job_id}",
                    _mark_failed, job.job_id, err,
                )
            except BackendError as inner:
                print(
                    f"[host-proxy] mark_failed (escalated) gave up; job "
                    f"{job.job_id} stuck in 'processing' until reconciled: "
                    f"{inner}",
                    flush=True,
                )
            continue
        print(
            f"[host-proxy] job {job.job_id} ready ({elapsed:.1f}s)", flush=True
        )

    print("[host-proxy] stopped", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
