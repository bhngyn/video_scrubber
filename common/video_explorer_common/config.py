from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Process-wide settings, populated from environment variables.

    Both backend and worker share this; container role distinguishes behavior.
    """

    model_config = SettingsConfigDict(env_file=None, extra="ignore")

    container_role: str = Field("unknown", alias="CONTAINER_ROLE")
    log_level: str = Field("INFO", alias="LOG_LEVEL")

    data_root: Path = Field(Path("/data"), alias="DATA_ROOT")
    test_videos_root: Path = Field(Path("/test-videos"), alias="TEST_VIDEOS_ROOT")
    db_path: Path = Field(Path("/data/incidents.db"), alias="DB_PATH")
    # Absolute *host* path corresponding to ``data_root`` — used to rewrite paths
    # in Premiere XML exports so the investigator's machine can find the files.
    host_data_root: Path | None = Field(None, alias="HOST_DATA_ROOT")
    # Optional separate root for proxy.mp4 files. When unset, proxies live next
    # to the other derived assets under ``data_root``. When set (typically to an
    # external drive mount), only proxies move there; originals, DB, waveforms,
    # thumbs, and motion stay under ``data_root``.
    proxy_data_root: Path | None = Field(None, alias="PROXY_DATA_ROOT")

    investigator_name: str = Field("Investigator", alias="INVESTIGATOR_NAME")

    # Locked-down by default so a colleague unpacking the dist tarball is safe
    # without editing .env. Developers flip both to ``1`` in their local .env.
    # The `.env.example` documents the trade-off; CLAUDE.md production audit
    # flagged these defaults.
    enable_diagnostics: bool = Field(False, alias="ENABLE_DIAGNOSTICS")
    dev_ingest_from_path: bool = Field(False, alias="DEV_INGEST_FROM_PATH")

    worker_max_concurrency: int | None = Field(None, alias="WORKER_MAX_CONCURRENCY")
    # Dedicated worker pool for proxy jobs so they aren't queued behind
    # waveform/thumb/motion jobs that compete for the same CPU slots.
    proxy_max_concurrency: int | None = Field(None, alias="PROXY_MAX_CONCURRENCY")
    # x264 preset for the proxy encode. `veryfast` is ~1.5–2× quicker than
    # `fast` at the same CRF for all-intra; `superfast` is ~3–4×. Bigger output
    # files but proxies live in derived/ and are disposable.
    proxy_x264_preset: str = Field("veryfast", alias="PROXY_X264_PRESET")
    # Inactivity watchdog for the proxy ffmpeg subprocess. If no stderr line is
    # received for this many seconds, the encode is killed and the job fails.
    # Prevents a hung ffmpeg process from occupying a worker slot indefinitely
    # on very long footage (e.g. 9-hour livestream captures). Set to 0 to
    # disable (not recommended in production).
    proxy_stall_timeout_s: float = Field(300.0, alias="PROXY_STALL_TIMEOUT_S")

    # ------------------------------------------------------------------ vision
    # Dedicated worker pool for the new ``vision`` ingest job (object detection
    # + per-frame & per-box embedding). Default 0 because the host MPS worker
    # owns it on Apple Silicon — the in-container CPU path is the fallback for
    # non-Apple-Silicon users (set to 1 there).
    vision_max_concurrency: int | None = Field(None, alias="VISION_MAX_CONCURRENCY")
    # Pytorch device for vision inference. ``mps`` on Apple Silicon hosts;
    # ``cpu`` in the container fallback. ``cuda`` accepted for completeness.
    vision_device: str = Field("mps", alias="VISION_DEVICE")
    # Embedding encoder choice. ViT-S/14 is fast; ViT-B/14 is ~3-5% better at
    # 4× the FLOPs. Switch requires re-ingest because embeddings aren't
    # comparable across encoders.
    vision_encoder: str = Field("dinov2_vits14", alias="VISION_ENCODER")
    # YOLO weights. yolov8n is ~6MB and fast on MPS; m/x trade speed for
    # marginal recall. Heavier than n is rarely worth it for forensic re-ID
    # where the encoder does the discriminative work, not the detector.
    vision_detector: str = Field("yolov8n", alias="VISION_DETECTOR")
    # Input resolution for the encoder. DINOv2 trains at 224 but supports
    # arbitrary sizes via positional-embedding interp; 518 is a common
    # fine-tune size and gives consistent quality wins on retrieval tasks.
    vision_input_size: int = Field(518, alias="VISION_INPUT_SIZE")
    # Per-detection minimum confidence. Below this we drop the box rather
    # than spend an embedding pass on a noisy candidate.
    vision_det_confidence: float = Field(0.4, alias="VISION_DET_CONFIDENCE")
    # Backend → host vision worker query URL. When set, the backend posts
    # crop/image search query images to this URL instead of embedding
    # locally — the host worker's already-warm MPS encoder is faster than
    # any in-container CPU torch path. Unset to force in-container embed
    # (requires torch + Pillow in backend/requirements.txt).
    vision_host_query_url: str | None = Field(
        None, alias="VISION_HOST_QUERY_URL"
    )
    # Port the host vision worker listens on for /embed-image queries
    # (only read by scripts/vision_worker_host.py — backend reads the full
    # URL above).
    vision_host_query_port: int = Field(
        8765, alias="VISION_HOST_QUERY_PORT"
    )

    @field_validator(
        "worker_max_concurrency",
        "proxy_max_concurrency",
        "vision_max_concurrency",
        mode="before",
    )
    @classmethod
    def _empty_to_none(cls, v):
        if v == "" or v is None:
            return None
        return v

    @property
    def log_dir(self) -> Path:
        return self.data_root / "logs"

    @property
    def job_log_dir(self) -> Path:
        return self.data_root / "logs" / "jobs"

    @property
    def incidents_dir(self) -> Path:
        return self.data_root / "incidents"

    @property
    def originals_root(self) -> Path:
        # Top-level peer of ``incidents/``. Bind-mounted ``:ro`` to the worker
        # so the worker can never modify originals — CLAUDE.md hard rule 1.
        # The backend keeps write access for ingest.
        return self.data_root / "originals"

    def originals_dir(self, incident_id: str) -> Path:
        return self.originals_root / incident_id

    @property
    def proxy_data_root_resolved(self) -> Path:
        return self.proxy_data_root or self.data_root

    @property
    def proxy_incidents_dir(self) -> Path:
        return self.proxy_data_root_resolved / "incidents"

    def derived_dir(self, video_id: str) -> Path:
        # Caller passes incident_id-relative video_id; layout is per CLAUDE.md
        # data/incidents/<incident_id>/derived/<video_id>/
        # but this helper is unused at the level — the actual path requires
        # incident_id which the caller has. Keep this method off the settings.
        raise NotImplementedError("Use video.derived_path() helper")

    def db_url(self) -> str:
        # aiosqlite for async access. Path may contain spaces; SQLAlchemy handles it.
        return f"sqlite+aiosqlite:///{self.db_path}"

    def resolved_concurrency(self) -> int:
        """Analysis pool size. Default: min(cpu_count // 2, 3). Explicit 0
        disables the pool (useful in odd deployments)."""
        if self.worker_max_concurrency is not None:
            return max(0, self.worker_max_concurrency)
        cpu = os.cpu_count() or 2
        return max(1, min(cpu // 2, 3))

    def resolved_proxy_concurrency(self) -> int:
        """Proxy pool size. Default 1. Set to 0 when running the host-side
        videotoolbox proxy worker on macOS so the in-container proxy pool
        stays empty (otherwise both processes race to claim proxy jobs)."""
        if self.proxy_max_concurrency is not None:
            return max(0, self.proxy_max_concurrency)
        return 1

    def resolved_vision_concurrency(self) -> int:
        """Vision pool size. Default 0 — the host MPS worker is primary.
        Set to 1 in environments without a host worker (Linux / Intel Mac)
        so the in-container CPU fallback runs."""
        if self.vision_max_concurrency is not None:
            return max(0, self.vision_max_concurrency)
        return 0


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
