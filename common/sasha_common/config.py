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

    investigator_name: str = Field("Investigator", alias="INVESTIGATOR_NAME")

    enable_diagnostics: bool = Field(True, alias="ENABLE_DIAGNOSTICS")
    dev_ingest_from_path: bool = Field(True, alias="DEV_INGEST_FROM_PATH")

    worker_max_concurrency: int | None = Field(None, alias="WORKER_MAX_CONCURRENCY")

    @field_validator("worker_max_concurrency", mode="before")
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
        """Worker default: min(cpu_count // 2, 3)."""
        if self.worker_max_concurrency:
            return max(1, self.worker_max_concurrency)
        cpu = os.cpu_count() or 2
        return max(1, min(cpu // 2, 3))


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
