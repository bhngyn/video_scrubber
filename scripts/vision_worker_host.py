#!/usr/bin/env python3
"""Host-side vision worker for Apple Silicon.

Runs natively on macOS so it can use ``mps`` (the M-series GPU), which is
unreachable from inside Docker Desktop's Linux VM. Talks HTTP to the
backend's ``/api/_internal/host-vision/*`` endpoints to claim and
complete vision jobs; never opens the SQLite DB directly. Same rationale
as the proxy host worker: SQLite WAL locks don't propagate cleanly across
the macOS+virtiofs boundary, so the backend stays the sole DB writer.

Pair with ``VISION_MAX_CONCURRENCY=0`` (the default) so the in-container
vision pool stays empty and doesn't race this process for the same jobs.

Setup:
- Run ``make install-vision-worker`` from the repo root. This:
  1. Creates a venv at ``~/.video-explorer/vision-venv``.
  2. Installs ``torch`` (with MPS), ``ultralytics``, ``Pillow``,
     ``numpy`` into the venv.
  3. Pre-downloads the DINOv2 + YOLOv8 weights into the per-user model
     cache so the first job doesn't pay the network round-trip.
  4. Installs a launchd plist that runs this script at login.
- Or run ``make vision-worker`` for a foreground session (debugging).

Env (all optional):
  DATA_ROOT           Absolute host path of the data dir. Default: <repo>/data.
  PROXY_DATA_ROOT     Absolute host path for proxy.mp4 files. Default: same as DATA_ROOT.
  BACKEND_URL         Base URL of the Video Explorer backend. Default http://127.0.0.1:7777.
  VISION_DEVICE       torch device. Default ``mps``; ``cpu`` and ``cuda`` accepted.
  VISION_ENCODER      DINOv2 variant. Default ``dinov2_vits14``.
  VISION_DETECTOR     YOLOv8 variant. Default ``yolov8n``.
  VISION_INPUT_SIZE   Encoder input resolution. Default 518.
  VISION_DET_CONFIDENCE  Per-detection confidence floor. Default 0.4.
  POLL_INTERVAL       Seconds between empty-claim polls. Default 1.0.
  HEARTBEAT_INTERVAL  Seconds between heartbeat POSTs. Default 30.0.

The endpoint contract this script speaks to lives in
``backend/app/api/host_vision.py``. If those endpoints change, update
the calls below.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import os
import signal
import socket
import sys
import time
import traceback
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CONTAINER_DATA_ROOT = Path("/data")
SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_DATA_ROOT = (REPO_ROOT / "data").resolve()

DATA_ROOT = Path(os.environ.get("DATA_ROOT") or DEFAULT_DATA_ROOT).resolve()
_PROXY_DATA_ROOT_ENV = os.environ.get("PROXY_DATA_ROOT")
PROXY_DATA_ROOT = (
    Path(_PROXY_DATA_ROOT_ENV).resolve() if _PROXY_DATA_ROOT_ENV else DATA_ROOT
)
BACKEND_URL = os.environ.get("BACKEND_URL", "http://127.0.0.1:7777").rstrip("/")
POLL_INTERVAL = float(os.environ.get("POLL_INTERVAL", "1.0"))
HEARTBEAT_INTERVAL = float(os.environ.get("HEARTBEAT_INTERVAL", "30.0"))
HTTP_TIMEOUT = float(os.environ.get("HTTP_TIMEOUT", "30.0"))
# Live query server: backend POSTs crop/image search queries here so they
# get embedded by the warm MPS pipeline instead of an in-container CPU
# torch install. 127.0.0.1 only — no external exposure.
QUERY_HOST = os.environ.get("VISION_QUERY_HOST", "127.0.0.1")
QUERY_PORT = int(os.environ.get("VISION_HOST_QUERY_PORT", "8765"))

WORKER_ID = f"host/{socket.gethostname()}/{os.getpid()}"
WORKER_ID_PREFIX = "host/"

_stop = False


def _on_signal(signum: int, _frame: object) -> None:
    global _stop
    _stop = True
    print(
        f"[host-vision] received signal {signum}, stopping after current job",
        flush=True,
    )


signal.signal(signal.SIGINT, _on_signal)
signal.signal(signal.SIGTERM, _on_signal)


def _log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[host-vision][{ts}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# HTTP helpers (stdlib)
# ---------------------------------------------------------------------------


# Alembic revision this script was tested against. See proxy_worker_host.py
# for rationale; bump in lockstep with backend migrations that touch columns
# this script reads (videos.*, processing_jobs.*, video_detections.*,
# video_frame_embeddings.*).
EXPECTED_SCHEMA_REV = "0011_marker_category_fk"


def _post(path: str, payload: dict[str, Any] | None) -> Any:
    """POST JSON to ``BACKEND_URL + path``. Returns parsed JSON or None
    for 204. Raises on transport / non-2xx."""
    url = f"{BACKEND_URL}{path}"
    body = (json.dumps(payload).encode("utf-8") if payload is not None else b"")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
        if resp.status == 204:
            return None
        if resp.status >= 400:
            raise RuntimeError(f"POST {path} -> {resp.status}")
        data = resp.read().decode("utf-8")
        return json.loads(data) if data else None


def _get(path: str) -> Any:
    """GET ``BACKEND_URL + path`` and return parsed JSON. Raises on
    transport / non-2xx."""
    url = f"{BACKEND_URL}{path}"
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
        if resp.status >= 400:
            raise RuntimeError(f"GET {path} -> {resp.status}")
        data = resp.read().decode("utf-8")
        return json.loads(data) if data else None


def _check_schema_rev() -> None:
    """One-shot startup check: warn loudly if backend's live alembic rev
    diverges from what this script was tested against. Doesn't fail-fast —
    a slightly-stale worker can still drain the queue, so we prefer log
    over crash to keep the system running while the operator updates."""
    try:
        payload = _get("/api/version")
    except Exception as exc:  # noqa: BLE001
        _log(f"version check skipped: {exc}")
        return
    live = (payload or {}).get("schema_rev")
    expected = (payload or {}).get("expected_schema_rev", EXPECTED_SCHEMA_REV)
    if live and live != EXPECTED_SCHEMA_REV:
        _log(
            f"SCHEMA-DRIFT: backend live_rev={live} "
            f"expected_rev={EXPECTED_SCHEMA_REV} backend_expected={expected} — "
            "rerun `make install-vision-worker` after pulling the latest tree.",
        )


# ---------------------------------------------------------------------------
# Path translation: container path -> host path.
# ---------------------------------------------------------------------------


def _to_host_path(container_path: str) -> Path:
    """Rewrite a /data/... or /proxy-data/... path the backend returns to
    the equivalent host filesystem path.

    The backend returns paths formatted with the *container* mount root
    (``settings.proxy_data_root_resolved`` in its env, which is
    ``/proxy-data`` in the docker-compose default). On the host, the
    same files live under ``DATA_ROOT`` / ``PROXY_DATA_ROOT``.
    """
    p = Path(container_path)
    parts = p.parts
    if parts and parts[0] == "/":
        parts = parts[1:]
    # /proxy-data/incidents/<i>/derived/<v>/proxy.mp4
    if parts and parts[0] == "proxy-data":
        return PROXY_DATA_ROOT.joinpath(*parts[1:])
    # /data/incidents/<i>/derived/<v>/proxy.mp4
    if parts and parts[0] == "data":
        return DATA_ROOT.joinpath(*parts[1:])
    # Fallback: assume already a host path.
    return p


# ---------------------------------------------------------------------------
# Heartbeat loop
# ---------------------------------------------------------------------------


async def _heartbeat_loop() -> None:
    """Heartbeat every HEARTBEAT_INTERVAL seconds while the worker is alive.

    Failures are logged and skipped — a missed heartbeat just makes the
    Settings page badge tick to "stale" briefly; never crashes the worker.
    """
    while not _stop:
        try:
            info = json.dumps(
                {
                    "device": os.environ.get("VISION_DEVICE", "mps"),
                    "encoder": os.environ.get("VISION_ENCODER", "dinov2_vits14"),
                    "detector": os.environ.get("VISION_DETECTOR", "yolov8n"),
                }
            )
            _post(
                "/api/_internal/host-vision/heartbeat",
                {
                    "worker_kind": "vision",
                    "host": socket.gethostname(),
                    "pid": os.getpid(),
                    "info": info,
                },
            )
        except Exception as exc:  # noqa: BLE001
            _log(f"heartbeat failed: {exc!r}")
        await asyncio.sleep(HEARTBEAT_INTERVAL)


# ---------------------------------------------------------------------------
# Vision pipeline (lazy import — don't pay torch's startup cost on cold start
# until we have actual work to do)
# ---------------------------------------------------------------------------


_pipeline = None


def _load_pipeline_once():
    """Lazy-build the encoder + detector. Reuses the shared module so the
    on-disk byte format matches the in-container fallback exactly."""
    global _pipeline
    if _pipeline is None:
        # Add the repo's common/ to sys.path so we can import the shared
        # encoder module without a pip install.
        sys.path.insert(0, str(REPO_ROOT / "common"))
        from video_explorer_common.vision import is_available, load_pipeline

        if not is_available():
            raise RuntimeError(
                "vision deps missing in this venv. Re-run "
                "`make install-vision-worker` to populate them."
            )
        _pipeline = load_pipeline()
    return _pipeline


def _extract_frame_jpeg(proxy_host_path: Path, second: float) -> bytes:
    """One ffmpeg call: seek to ``second`` and dump one MJPEG frame to stdout.

    Mirrors the in-container ``vision_job._extract_frame_bytes`` so the
    encoder sees the same frame regardless of which worker handled the job.
    """
    import subprocess

    args = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{second:.3f}",
        "-i",
        str(proxy_host_path),
        "-frames:v",
        "1",
        "-c:v",
        "mjpeg",
        "-q:v",
        "2",
        "-f",
        "image2pipe",
        "-",
    ]
    res = subprocess.run(args, capture_output=True, timeout=30)
    if res.returncode != 0:
        raise RuntimeError(
            f"ffmpeg rc={res.returncode}: {res.stderr.decode('utf-8', 'replace')[-300:]}"
        )
    if not res.stdout:
        raise RuntimeError("ffmpeg produced no frame data")
    return res.stdout


def _select_sample_seconds(
    motion_samples: list[float] | None, duration: float
) -> list[int]:
    """Same selection logic as worker.app.jobs.phash_job.select_sample_seconds.

    Reimplemented here to keep this script's dep on the in-repo worker
    package narrow (we already pull in common/ for the encoder).
    """
    SCENE_THRESHOLD = 0.3
    PHASH_FLOOR_INTERVAL_S = 10.0
    MAX_SAMPLES = 600
    if duration <= 0:
        return []
    last = max(0, int(duration) - 1)
    secs: set[int] = {0}
    if last > 0:
        secs.add(last)
    if motion_samples:
        for i, score in enumerate(motion_samples):
            if score >= SCENE_THRESHOLD:
                secs.add(i)
    ordered = sorted(secs)
    floor_extra: list[int] = []
    if ordered:
        prev = ordered[0]
        for s in ordered[1:]:
            gap = s - prev
            if gap > PHASH_FLOOR_INTERVAL_S:
                n_extra = int(gap // PHASH_FLOOR_INTERVAL_S)
                for k in range(1, n_extra + 1):
                    cand = prev + int(round(k * PHASH_FLOOR_INTERVAL_S))
                    if cand < s:
                        floor_extra.append(cand)
            prev = s
    secs.update(floor_extra)
    out = sorted(secs)
    if len(out) > MAX_SAMPLES:
        step = len(out) / MAX_SAMPLES
        out = [out[int(i * step)] for i in range(MAX_SAMPLES)]
    return out


def _read_motion_samples(incident_id: str, video_id: str) -> list[float] | None:
    motion_path = DATA_ROOT / "incidents" / incident_id / "derived" / video_id / "motion.json"
    if not motion_path.exists():
        return None
    try:
        raw = json.loads(motion_path.read_text())
        return [float(x) for x in (raw.get("samples") or [])]
    except Exception:
        return None


def _process_job(claim: dict[str, Any]) -> None:
    """End-to-end processing of one vision job."""
    job_id = int(claim["job_id"])
    video_id = claim["video_id"]
    incident_id = claim["incident_id"]
    fps = float(claim.get("fps") or 0.0)
    duration = float(claim.get("duration_seconds") or 0.0)
    proxy_host = _to_host_path(claim["proxy_path_in_container"])

    if not proxy_host.exists():
        raise RuntimeError(f"proxy missing on host at {proxy_host}")
    if fps <= 0 or duration <= 0:
        raise RuntimeError(f"invalid metadata fps={fps} duration={duration}")

    _post(
        f"/api/_internal/host-vision/jobs/{job_id}/progress",
        {"progress": 1, "stage": "loading model", "progress_detail": None},
    )
    pipeline = _load_pipeline_once()

    motion_samples = _read_motion_samples(incident_id, video_id)
    sample_secs = _select_sample_seconds(motion_samples, duration)
    if not sample_secs:
        _post(
            f"/api/_internal/host-vision/jobs/{job_id}/complete",
            {"encoder": pipeline.encoder_name, "samples": []},
        )
        return

    n = len(sample_secs)
    encoder_name = pipeline.encoder_name
    samples_out: list[dict[str, Any]] = []

    from PIL import Image  # type: ignore[import-untyped]

    last_progress_pct = 1
    for i, sec in enumerate(sample_secs):
        if _stop:
            break
        try:
            jpeg = _extract_frame_jpeg(proxy_host, float(sec))
        except RuntimeError as exc:
            _log(f"job {job_id}: skip second={sec}: {exc}")
            continue
        try:
            with Image.open(__import__("io").BytesIO(jpeg)) as img:
                img.load()
                if img.mode != "RGB":
                    img = img.convert("RGB")
                result = pipeline.run(img)
        except Exception as exc:  # noqa: BLE001
            _log(f"job {job_id}: encoder error at second={sec}: {exc}")
            continue

        sample_payload: dict[str, Any] = {
            "frame_number": int(round(sec * fps)),
            "seconds": float(sec),
            "encoder": result.encoder,
            "embedding_b64": base64.b64encode(result.frame_embedding).decode("ascii"),
            "detections": [
                {
                    "class_name": d.class_name,
                    "confidence": d.confidence,
                    "bbox_x": d.bbox_x,
                    "bbox_y": d.bbox_y,
                    "bbox_w": d.bbox_w,
                    "bbox_h": d.bbox_h,
                    "embedding_b64": base64.b64encode(d.embedding).decode("ascii"),
                }
                for d in result.detections
            ],
        }
        samples_out.append(sample_payload)

        # Throttle progress posts: only when the integer percentage moves.
        pct = max(1, min(99, int((i + 1) / n * 100)))
        if pct != last_progress_pct:
            last_progress_pct = pct
            try:
                _post(
                    f"/api/_internal/host-vision/jobs/{job_id}/progress",
                    {
                        "progress": pct,
                        "stage": "embedding",
                        "progress_detail": f"{i+1}/{n} frames",
                    },
                )
            except Exception as exc:  # noqa: BLE001
                _log(f"job {job_id}: progress post failed: {exc}")

    _post(
        f"/api/_internal/host-vision/jobs/{job_id}/complete",
        {"encoder": encoder_name, "samples": samples_out},
    )
    _log(
        f"job {job_id}: completed video={video_id} samples={len(samples_out)} encoder={encoder_name}"
    )


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------


async def _claim_loop() -> None:
    backoff_s = POLL_INTERVAL
    while not _stop:
        try:
            claim = _post(
                "/api/_internal/host-vision/claim",
                {"worker_id": WORKER_ID},
            )
        except urllib.error.URLError as exc:
            _log(f"claim transport error: {exc}")
            await asyncio.sleep(min(backoff_s, 5.0))
            backoff_s = min(backoff_s * 2, 5.0)
            continue
        backoff_s = POLL_INTERVAL

        if claim is None:
            await asyncio.sleep(POLL_INTERVAL)
            continue

        job_id = int(claim["job_id"])
        try:
            await asyncio.to_thread(_process_job, claim)
        except Exception as exc:  # noqa: BLE001
            tb = traceback.format_exc(limit=12)
            _log(f"job {job_id}: failed: {exc}\n{tb}")
            with contextlib.suppress(Exception):
                _post(
                    f"/api/_internal/host-vision/jobs/{job_id}/failed",
                    {"error": f"{type(exc).__name__}: {exc}"[:4000]},
                )


async def _main() -> int:
    _log(f"starting; worker_id={WORKER_ID} backend={BACKEND_URL}")
    _log(f"expected_schema_rev={EXPECTED_SCHEMA_REV}")
    _check_schema_rev()
    # Reconcile any stale claim from a previous run before we start polling.
    try:
        res = _post(
            "/api/_internal/host-vision/reconcile-stale",
            {"worker_id_prefix": WORKER_ID_PREFIX},
        )
        if res:
            _log(f"reconciled {res.get('reset', 0)} stale host claims")
    except Exception as exc:  # noqa: BLE001
        _log(f"reconcile failed (non-fatal): {exc}")

    query_server = _start_query_server()
    hb_task = asyncio.create_task(_heartbeat_loop())
    try:
        await _claim_loop()
    finally:
        hb_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await hb_task
        if query_server is not None:
            query_server.shutdown()
    return 0


# ---------------------------------------------------------------------------
# Live query HTTP server
# ---------------------------------------------------------------------------
#
# Backend posts an image to /embed-image; we run it through the already-warm
# pipeline.encoder and return the raw float32 LE embedding bytes. Localhost-
# bound; no auth, no TLS — relies on the OS firewall for network isolation.


def _start_query_server():
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading

    class _Handler(BaseHTTPRequestHandler):
        # Quiet the per-request access log; we have our own.
        def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path != "/health":
                self.send_error(404)
                return
            try:
                pipeline = _load_pipeline_once()
                payload = json.dumps(
                    {"ok": True, "encoder": pipeline.encoder_name}
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except Exception as exc:  # noqa: BLE001
                msg = json.dumps({"ok": False, "error": str(exc)}).encode("utf-8")
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)

        def do_POST(self) -> None:  # noqa: N802
            if self.path == "/launchctl":
                self._handle_launchctl()
                return
            if self.path != "/embed-image":
                self.send_error(404)
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 25_000_000:
                self.send_error(400, "missing or oversized body")
                return
            raw = self.rfile.read(length)
            t0 = time.monotonic()
            try:
                from PIL import Image

                img = Image.open(io.BytesIO(raw))
                img.load()
                if img.mode != "RGB":
                    img = img.convert("RGB")
                pipeline = _load_pipeline_once()
                emb = pipeline.embed_image(img)
            except Exception as exc:  # noqa: BLE001
                _log(f"embed-image failed: {exc!r}")
                msg = json.dumps({"error": str(exc)}).encode("utf-8")
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)
                return
            ms = int((time.monotonic() - t0) * 1000)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(emb)))
            self.send_header("X-Encoder", pipeline.encoder_name)
            self.send_header("X-Embed-Ms", str(ms))
            self.end_headers()
            self.wfile.write(emb)

        # Settings panel calls this to start/stop/restart launchd-managed
        # workers. We're already a host process running as the user, so we
        # have the right privileges; the backend (in Docker) doesn't.
        # Allowed services map 1:1 to the plists scripts/install_*_launchd.sh
        # write into ~/Library/LaunchAgents/.
        _ALLOWED_SERVICES = {"proxy-worker", "vision-worker"}
        _ALLOWED_ACTIONS = {"start", "stop", "restart"}

        def _handle_launchctl(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 4096:
                self.send_error(400, "missing or oversized body")
                return
            try:
                body = json.loads(self.rfile.read(length))
                service = body["service"]
                action = body["action"]
            except (ValueError, KeyError, TypeError):
                self.send_error(400, "expected JSON {service, action}")
                return
            if (
                service not in self._ALLOWED_SERVICES
                or action not in self._ALLOWED_ACTIONS
            ):
                self.send_error(400, "invalid service or action")
                return

            label = f"com.video-explorer.{service}"
            uid = os.getuid()
            target = f"gui/{uid}/{label}"
            plist = os.path.expanduser(
                f"~/Library/LaunchAgents/{label}.plist"
            )

            # Sequencing: stop / restart both send SIGTERM. The proxy
            # worker has a SIGINT/SIGTERM handler that finishes the
            # current job before exiting (scripts/proxy_worker_host.py),
            # so an in-flight encode isn't lost. Restart relies on the
            # plist's KeepAlive=true to bring the worker back; stop uses
            # bootout to keep it down until the user clicks Start.
            if action == "start":
                if not os.path.exists(plist):
                    self._launchctl_response(
                        500, False, "", f"plist missing: {plist}"
                    )
                    return
                cmd = ["launchctl", "bootstrap", f"gui/{uid}", plist]
            elif action == "stop":
                cmd = ["launchctl", "bootout", target]
            else:  # restart
                cmd = ["launchctl", "kickstart", "-k", target]

            import subprocess

            try:
                proc = subprocess.run(
                    cmd, capture_output=True, text=True, timeout=10
                )
            except subprocess.TimeoutExpired as exc:
                self._launchctl_response(500, False, "", f"timeout: {exc}")
                return
            stdout = (proc.stdout or "")[:1000]
            stderr = (proc.stderr or "")[:1000]
            ok = proc.returncode == 0
            # bootstrap fails with "service already loaded" if the plist
            # is already bootstrapped — treat as success since the user's
            # intent ("be running") is satisfied.
            if (
                action == "start"
                and not ok
                and "already loaded" in (stderr + stdout).lower()
            ):
                ok = True
            self._launchctl_response(200 if ok else 500, ok, stdout, stderr)

        def _launchctl_response(
            self, status_code: int, ok: bool, stdout: str, stderr: str
        ) -> None:
            payload = json.dumps(
                {"ok": ok, "stdout": stdout, "stderr": stderr}
            ).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    try:
        server = ThreadingHTTPServer((QUERY_HOST, QUERY_PORT), _Handler)
    except OSError as exc:
        _log(f"query server bind failed on {QUERY_HOST}:{QUERY_PORT}: {exc}")
        return None
    threading.Thread(
        target=server.serve_forever, name="vision-query-server", daemon=True
    ).start()
    _log(f"query server listening on http://{QUERY_HOST}:{QUERY_PORT}")
    return server


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_main()))
