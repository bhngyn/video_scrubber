"""Upload-hardening tests for POST /api/incidents/{id}/videos.

Covers the four guards added to upload_video:

1. Extension allowlist  — .txt (and any non-video suffix) → 400.
2. Free-space precheck  — statvfs returns tiny f_bavail → 413.
3. Corrupt-file reject  — probe_source_or_raise raises SourceValidationError
                          → 400, and the partial file is removed.
4. Abort cleanup        — exception mid-write → no leftover file in originals/.
"""
from __future__ import annotations

import os
from collections.abc import AsyncIterator, Iterator
from datetime import datetime, timezone
from pathlib import Path

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import Incident, new_id
from video_explorer_common.db.session import async_session as real_async_session
from video_explorer_common.ingest.proxy_validate import SourceValidationError


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def tmp_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Point DATA_ROOT at a tmp directory so originals/ is isolated per test."""
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("DATA_ROOT", str(data))
    monkeypatch.setenv("DB_PATH", str(data / "incidents.db"))
    monkeypatch.setenv("DEV_INGEST_FROM_PATH", "false")
    monkeypatch.delenv("PROXY_DATA_ROOT", raising=False)
    get_settings.cache_clear()
    yield data
    get_settings.cache_clear()


@pytest_asyncio.fixture
async def upload_client(
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
) -> AsyncIterator[AsyncClient]:
    """Full app client with both DB and DATA_ROOT wired to tmp directories."""
    from app.main import create_app

    app = create_app()

    async def _override() -> AsyncIterator[AsyncSession]:
        async with sessionmaker_() as session:
            yield session

    app.dependency_overrides[real_async_session] = _override
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


async def _create_incident(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> str:
    """Insert a bare Incident row and return its id."""
    async with sessionmaker_() as session:
        incident = Incident(
            id=new_id(),
            name="test-case",
            created_at=datetime.now(timezone.utc),
        )
        session.add(incident)
        await session.commit()
        return incident.id


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _originals_dir(data: Path, incident_id: str) -> Path:
    return data / "incidents" / incident_id / "originals"


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_extension_reject_returns_400(
    upload_client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
) -> None:
    """A .txt-named file must be rejected before any disk I/O (400)."""
    incident_id = await _create_incident(sessionmaker_)

    res = await upload_client.post(
        f"/api/incidents/{incident_id}/videos",
        files={"file": ("evidence.txt", b"not a video", "text/plain")},
    )

    assert res.status_code == 400, res.text
    assert "Unsupported extension" in res.json()["detail"]

    # No file should have been written.
    originals = _originals_dir(tmp_data, incident_id)
    if originals.exists():
        assert list(originals.iterdir()) == []


@pytest.mark.asyncio
async def test_extension_reject_various_non_video_extensions(
    upload_client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
) -> None:
    """Multiple non-video suffixes all trigger 400."""
    incident_id = await _create_incident(sessionmaker_)

    for bad_name in ("clip.pdf", "clip.exe", "clip.zip", "clip"):
        res = await upload_client.post(
            f"/api/incidents/{incident_id}/videos",
            files={"file": (bad_name, b"junk", "application/octet-stream")},
        )
        assert res.status_code == 400, f"Expected 400 for {bad_name!r}, got {res.status_code}"


@pytest.mark.asyncio
async def test_free_space_reject_returns_413(
    upload_client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When statvfs reports insufficient free space, return 413.

    Strategy: monkeypatch os.statvfs to return tiny free space AND patch
    the Request.headers mapping so the route sees a large Content-Length —
    the combination triggers the 413 branch without needing to actually
    transmit multi-GB data.
    """
    incident_id = await _create_incident(sessionmaker_)

    # statvfs returns only 1 byte free.
    class _TinyStatvfs:
        f_bavail = 1
        f_frsize = 1  # 1 byte free total

    monkeypatch.setattr(os, "statvfs", lambda _path: _TinyStatvfs())

    # Patch the route's request-header lookup so it sees a huge Content-Length.
    # We intercept at the FastAPI/Starlette Request level via a middleware-like
    # approach: monkey-patch the headers fixture that videos.py reads.
    import app.api.videos as videos_mod
    from fastapi import Request

    _real_upload_video = videos_mod.upload_video.__wrapped__ if hasattr(
        videos_mod.upload_video, "__wrapped__"
    ) else None

    # Simpler: just send a large fake content-length header directly.
    # httpx will include content-length automatically for the multipart body;
    # we wrap the request in ASGI middleware that overrides the header value.
    small_payload = b"fake"
    large_cl = str(10 * 1024 * 1024 * 1024)  # 10 GiB claimed

    from starlette.middleware.base import BaseHTTPMiddleware
    from starlette.requests import Request as StarletteRequest
    from starlette.responses import Response

    class _InjectContentLength(BaseHTTPMiddleware):
        async def dispatch(self, request: StarletteRequest, call_next):
            # Override the scope so the route sees a huge content-length.
            scope = dict(request.scope)
            headers = dict(request.headers)
            headers["content-length"] = large_cl
            from starlette.datastructures import Headers
            scope["headers"] = [
                (k.lower().encode(), v.encode()) for k, v in headers.items()
            ]
            patched = StarletteRequest(scope, request._receive, request._send)
            return await call_next(patched)

    # Rebuild the client with the middleware injected.
    from app.main import create_app
    from video_explorer_common.db.session import async_session as real_async_session

    app2 = create_app()
    app2.add_middleware(_InjectContentLength)

    async def _override() -> AsyncIterator[AsyncSession]:
        async with sessionmaker_() as session:
            yield session

    app2.dependency_overrides[real_async_session] = _override
    transport2 = ASGITransport(app=app2)
    async with AsyncClient(transport=transport2, base_url="http://test") as cl2:
        res = await cl2.post(
            f"/api/incidents/{incident_id}/videos",
            files={"file": ("clip.mp4", small_payload, "video/mp4")},
        )

    assert res.status_code == 413, res.text
    assert "disk space" in res.json()["detail"].lower()


@pytest.mark.asyncio
async def test_free_space_check_skipped_when_no_content_length(
    upload_client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Chunked upload without Content-Length header skips the space check."""
    incident_id = await _create_incident(sessionmaker_)

    # Tiny free space — but no content-length means skip the check.
    class _TinyStatvfs:
        f_bavail = 1
        f_frsize = 1

    monkeypatch.setattr(os, "statvfs", lambda _path: _TinyStatvfs())

    # Also mock probe so it doesn't fail on our fake bytes.
    import app.api.videos as videos_mod

    monkeypatch.setattr(videos_mod, "probe_source_or_raise", lambda _p: None)

    small = b"fake-mp4-bytes"
    res = await upload_client.post(
        f"/api/incidents/{incident_id}/videos",
        files={"file": ("clip.mp4", small, "video/mp4")},
        # httpx will send content-length for small payloads; strip it.
        headers={"content-length": ""},
    )

    # Should NOT be 413 (the space check was skipped).
    # It may be 201 (with mocked probe) or some other error — just not 413.
    assert res.status_code != 413, res.text


@pytest.mark.asyncio
async def test_corrupt_file_rejected_and_partial_removed(
    upload_client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """probe_source_or_raise raising SourceValidationError → 400, no leftover."""
    incident_id = await _create_incident(sessionmaker_)

    import app.api.videos as videos_mod

    monkeypatch.setattr(
        videos_mod,
        "probe_source_or_raise",
        lambda _p: (_ for _ in ()).throw(SourceValidationError("moov atom not found")),
    )

    res = await upload_client.post(
        f"/api/incidents/{incident_id}/videos",
        files={"file": ("clip.mp4", b"corrupt data", "video/mp4")},
    )

    assert res.status_code == 400, res.text
    assert "Not a valid video" in res.json()["detail"]

    # The partial file must have been cleaned up.
    originals = _originals_dir(tmp_data, incident_id)
    if originals.exists():
        remaining = list(originals.iterdir())
        assert remaining == [], f"Leftover files after corrupt-file reject: {remaining}"


@pytest.mark.asyncio
async def test_abort_cleanup_removes_partial_file(
    upload_client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If the write loop raises mid-stream, the partial file is removed."""
    incident_id = await _create_incident(sessionmaker_)

    # Patch aiofiles.open so the write raises after a few chunks.
    import aiofiles
    import aiofiles.threadpool

    original_open = aiofiles.open

    call_count = 0

    class _FakeFile:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def write(self, data: bytes) -> None:
            nonlocal call_count
            call_count += 1
            if call_count >= 2:
                raise OSError("simulated disk write error")

    def _patched_open(path, mode="r", **kwargs):
        if "wb" in mode:
            # Also create the file so unlink(missing_ok=True) has something to remove.
            Path(path).touch()
            return _FakeFile()
        return original_open(path, mode, **kwargs)

    monkeypatch.setattr(aiofiles, "open", _patched_open)

    # Send enough data to trigger at least 2 chunk writes (>1 MiB).
    payload = b"A" * (2 * 1024 * 1024 + 1)

    import app.api.videos as videos_mod

    monkeypatch.setattr(videos_mod, "probe_source_or_raise", lambda _p: None)

    with pytest.raises(Exception):
        # The client will see a 500 / connection error from the OSError.
        res = await upload_client.post(
            f"/api/incidents/{incident_id}/videos",
            files={"file": ("clip.mp4", payload, "video/mp4")},
        )
        # If it doesn't raise, it must be a 5xx.
        assert res.status_code >= 500

    # Regardless of how it surfaced, originals/ must be clean.
    originals = _originals_dir(tmp_data, incident_id)
    if originals.exists():
        remaining = list(originals.iterdir())
        assert remaining == [], f"Partial file not cleaned up: {remaining}"
