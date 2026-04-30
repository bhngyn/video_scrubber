"""Tests for the GET/PATCH /api/_diag/proxy-data-root endpoints.

The GET surfaces the configured PROXY_DATA_ROOT from `.env`, the in-container
mount point, and a write-probe that flips ``mount_appears_healthy`` to true
only when the bind-mount is real and writable. The PATCH writes the new
value into the host's `.env` (which the docker-compose bind-mount makes
available at /app/.env).

These tests stand up a minimal app with just the diag router so they don't
pull in the full app.main wiring.
"""
from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from video_explorer_common.config import get_settings


@pytest.fixture
def tmp_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Redirect the diag module's `.env` path + container mount to tmp dirs.

    The endpoint normally reads /app/.env and probes /proxy-data. In tests
    we point both at tmp_path so we can assert real I/O without depending
    on the host-side bind mount.
    """
    monkeypatch.setenv("DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("DB_PATH", str(tmp_path / "incidents.db"))
    monkeypatch.delenv("PROXY_DATA_ROOT", raising=False)
    get_settings.cache_clear()

    env_file = tmp_path / ".env"
    mount = tmp_path / "proxy-data"
    mount.mkdir()

    from app.api import diag as diag_mod

    monkeypatch.setattr(diag_mod, "_env_path", lambda: env_file)
    monkeypatch.setattr(diag_mod, "_PROXY_MOUNT_IN_CONTAINER", mount)

    yield tmp_path
    get_settings.cache_clear()


@pytest_asyncio.fixture
async def diag_client(tmp_env: Path) -> AsyncIterator[AsyncClient]:
    from app.api.diag import router as diag_router

    app = FastAPI()
    app.include_router(diag_router, prefix="/api")
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac


@pytest.mark.asyncio
async def test_get_reports_unconfigured_when_env_missing(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    """Fresh project with no `.env` file at all → configured_path is null,
    env_file_present is false, and the mount probe still runs."""
    # Don't create .env on purpose.
    res = await diag_client.get("/api/_diag/proxy-data-root")
    assert res.status_code == 200
    body = res.json()
    assert body["configured_path"] is None
    assert body["env_file_present"] is False
    assert body["effective_path_in_container"].endswith("proxy-data")
    assert body["mount"]["mount_appears_healthy"] is True
    assert body["mount"]["writable"] is True


@pytest.mark.asyncio
async def test_get_reports_configured_path(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    (tmp_env / ".env").write_text("PROXY_DATA_ROOT=/Volumes/Evidence/proxies\n")
    res = await diag_client.get("/api/_diag/proxy-data-root")
    assert res.status_code == 200
    body = res.json()
    assert body["configured_path"] == "/Volumes/Evidence/proxies"
    assert body["env_file_present"] is True


@pytest.mark.asyncio
async def test_get_mount_health_failure_when_path_missing(
    diag_client: AsyncClient, tmp_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If the in-container mount point doesn't exist (e.g. the user
    misconfigured the bind mount) the probe must surface that clearly."""
    from app.api import diag as diag_mod

    monkeypatch.setattr(diag_mod, "_PROXY_MOUNT_IN_CONTAINER", tmp_env / "does-not-exist")
    res = await diag_client.get("/api/_diag/proxy-data-root")
    assert res.status_code == 200
    body = res.json()
    assert body["mount"]["exists"] is False
    assert body["mount"]["mount_appears_healthy"] is False
    assert "error" in body["mount"]


@pytest.mark.asyncio
async def test_patch_writes_env_and_creates_file(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    """PATCH against a clean repo (no `.env` yet) should NOT 500 — the
    docker-compose bind-mount creates the file on first start, but for a
    safety net we surface a 500 only when the bind-mount itself is broken.

    In this test we pre-create an empty .env to mimic a bind-mounted file.
    """
    (tmp_env / ".env").write_text("")
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root",
        json={"path": "/Volumes/Evidence/proxies"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["configured_path"] == "/Volumes/Evidence/proxies"
    assert body["restart_required"] is True
    assert "docker compose up -d" in body["restart_command"]

    # The .env file must actually contain the new line.
    assert "PROXY_DATA_ROOT=/Volumes/Evidence/proxies" in (tmp_env / ".env").read_text()


@pytest.mark.asyncio
async def test_patch_500_when_env_missing(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    """If the bind-mount isn't wired up the file simply isn't there. The
    backend can't conjure it (it lives on the host); surface a clear 500
    with operator-actionable advice rather than silently succeed."""
    # No .env created.
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root",
        json={"path": "/Volumes/Evidence/proxies"},
    )
    assert res.status_code == 500
    assert "/app/.env" in res.json()["detail"]


@pytest.mark.asyncio
async def test_patch_replaces_existing_value_in_place(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    (tmp_env / ".env").write_text(
        "# preamble\n"
        "INVESTIGATOR_NAME=Brian\n"
        "PROXY_DATA_ROOT=/old\n"
        "LOG_LEVEL=INFO\n"
    )
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root",
        json={"path": "/Volumes/New/proxies"},
    )
    assert res.status_code == 200
    text = (tmp_env / ".env").read_text()
    # In-place replacement preserves order and surrounding lines.
    assert text == (
        "# preamble\n"
        "INVESTIGATOR_NAME=Brian\n"
        "PROXY_DATA_ROOT=/Volumes/New/proxies\n"
        "LOG_LEVEL=INFO\n"
    )


@pytest.mark.asyncio
async def test_patch_clears_value_when_path_null(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    (tmp_env / ".env").write_text("PROXY_DATA_ROOT=/old\n")
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root",
        json={"path": None},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["configured_path"] is None
    # Cleared value is written as an empty (quoted) string for visibility.
    assert 'PROXY_DATA_ROOT=""' in (tmp_env / ".env").read_text()


@pytest.mark.asyncio
async def test_patch_rejects_relative_path(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    (tmp_env / ".env").write_text("")
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root",
        json={"path": "Volumes/relative"},
    )
    assert res.status_code == 400
    assert "absolute" in res.json()["detail"].lower()


@pytest.mark.asyncio
async def test_patch_rejects_shell_metacharacters(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    """Defense in depth: even though the backend just writes the value into
    `.env` (no shell exec), a value with backticks / `$()` could be picked
    up by docker-compose env interpolation in surprising ways."""
    (tmp_env / ".env").write_text("")
    bad_paths = [
        "/Volumes/has$dollar",
        "/Volumes/has`backtick`",
        "/Volumes/has\nnewline",
    ]
    for p in bad_paths:
        res = await diag_client.patch(
            "/api/_diag/proxy-data-root", json={"path": p}
        )
        assert res.status_code == 400, f"expected 400 for {p!r}"


@pytest.mark.asyncio
async def test_patch_rejects_overly_long_path(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    (tmp_env / ".env").write_text("")
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root", json={"path": "/" + "a" * 5000}
    )
    assert res.status_code == 400


@pytest.mark.asyncio
async def test_patch_accepts_path_with_spaces(
    diag_client: AsyncClient, tmp_env: Path
) -> None:
    """macOS volumes routinely contain spaces (`/Volumes/My Drive`). The
    endpoint must accept these and round-trip the value verbatim."""
    (tmp_env / ".env").write_text("")
    res = await diag_client.patch(
        "/api/_diag/proxy-data-root",
        json={"path": "/Volumes/My Drive/proxies"},
    )
    assert res.status_code == 200
    # Verify by reading back through the GET.
    get = await diag_client.get("/api/_diag/proxy-data-root")
    assert get.json()["configured_path"] == "/Volumes/My Drive/proxies"
