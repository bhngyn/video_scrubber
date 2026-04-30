"""Tests for the proxy storage / nuke / regenerate diag endpoints.

Mounts only the diag router on a minimal FastAPI app so these tests don't
depend on ``app.main.create_app`` (which pulls in unrelated routers).
"""
from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from datetime import datetime, timezone
from pathlib import Path

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import (
    Incident,
    JobKind,
    JobStatus,
    ProcessingJob,
    Video,
    new_id,
)
from video_explorer_common.db.session import async_session as real_async_session


@pytest.fixture
def tmp_data_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Point storage helpers at a clean tmp data root for the test."""
    monkeypatch.setenv("DATA_ROOT", str(tmp_path))
    monkeypatch.setenv("DB_PATH", str(tmp_path / "incidents.db"))
    monkeypatch.delenv("PROXY_DATA_ROOT", raising=False)
    get_settings.cache_clear()
    yield tmp_path
    get_settings.cache_clear()


@pytest_asyncio.fixture
async def diag_client(
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data_root: Path,
) -> AsyncIterator[AsyncClient]:
    """Minimal app with just the diag router. Sidesteps app.main imports."""
    from app.api.diag import router as diag_router

    app = FastAPI()
    app.include_router(diag_router, prefix="/api")

    async def _override() -> AsyncIterator[AsyncSession]:
        async with sessionmaker_() as session:
            yield session

    app.dependency_overrides[real_async_session] = _override
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


@pytest_asyncio.fixture
async def world(
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_data_root: Path,
) -> dict[str, object]:
    """Two incidents, three videos, three proxy jobs in 'ready', proxy files
    on disk with distinct sizes, plus a non-proxy job that must survive."""
    from video_explorer_common.storage import ensure_derived_layout, proxy_path

    now = datetime.now(timezone.utc)
    inc_a = Incident(id=new_id(), name="Alpha", created_at=now)
    inc_b = Incident(id=new_id(), name="Beta", created_at=now)
    v1 = Video(
        id=new_id(),
        incident_id=inc_a.id,
        original_path="/tmp/v1.mp4",
        original_filename="v1.mp4",
        created_at=now,
    )
    v2 = Video(
        id=new_id(),
        incident_id=inc_a.id,
        original_path="/tmp/v2.mp4",
        original_filename="v2.mp4",
        created_at=now,
    )
    v3 = Video(
        id=new_id(),
        incident_id=inc_b.id,
        original_path="/tmp/v3.mp4",
        original_filename="v3.mp4",
        created_at=now,
    )

    async with sessionmaker_() as session:
        session.add_all([inc_a, inc_b, v1, v2, v3])
        await session.flush()
        session.add_all(
            [
                ProcessingJob(
                    video_id=v1.id, kind=JobKind.proxy, status=JobStatus.ready,
                    progress=100, created_at=now,
                ),
                ProcessingJob(
                    video_id=v2.id, kind=JobKind.proxy, status=JobStatus.ready,
                    progress=100, created_at=now,
                ),
                ProcessingJob(
                    video_id=v3.id, kind=JobKind.proxy, status=JobStatus.ready,
                    progress=100, created_at=now,
                ),
                # Distractor: a non-proxy job that must NEVER be touched.
                ProcessingJob(
                    video_id=v1.id, kind=JobKind.waveform_1s, status=JobStatus.ready,
                    progress=100, created_at=now,
                ),
            ]
        )
        await session.commit()

    sizes = {v1.id: 100, v2.id: 250, v3.id: 500}
    for vid_obj, inc in ((v1, inc_a), (v2, inc_a), (v3, inc_b)):
        ensure_derived_layout(inc.id, vid_obj.id)
        proxy_path(inc.id, vid_obj.id).write_bytes(b"x" * sizes[vid_obj.id])

    return {
        "inc_a": inc_a, "inc_b": inc_b,
        "v1": v1, "v2": v2, "v3": v3,
        "sizes": sizes,
    }


@pytest.mark.asyncio
async def test_storage_reports_present_count_and_total_bytes(
    diag_client: AsyncClient, world: dict[str, object]
) -> None:
    res = await diag_client.get("/api/_diag/storage")
    assert res.status_code == 200
    body = res.json()
    sizes = world["sizes"]  # type: ignore[index]
    assert body["videos"] == 3
    assert body["proxies_present"] == 3
    assert body["proxy_bytes_total"] == sum(sizes.values())


@pytest.mark.asyncio
async def test_nuke_removes_every_proxy_file_and_job_row(
    diag_client: AsyncClient,
    world: dict[str, object],
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    from video_explorer_common.storage import proxy_path
    from sqlalchemy import select

    sizes = world["sizes"]  # type: ignore[index]
    res = await diag_client.delete("/api/_diag/proxies")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["files_removed"] == 3
    assert body["jobs_dropped"] == 3
    assert body["bytes_reclaimed"] == sum(sizes.values())

    # Files gone for every video.
    for inc_key, v_key in (("inc_a", "v1"), ("inc_a", "v2"), ("inc_b", "v3")):
        inc = world[inc_key]  # type: ignore[index]
        v = world[v_key]  # type: ignore[index]
        assert not proxy_path(inc.id, v.id).exists()

    # Proxy job rows gone, but the unrelated waveform_1s job survives.
    async with sessionmaker_() as session:
        proxy_jobs = (
            await session.execute(
                select(ProcessingJob).where(ProcessingJob.kind == JobKind.proxy)
            )
        ).scalars().all()
        assert proxy_jobs == []

        waveform_jobs = (
            await session.execute(
                select(ProcessingJob).where(ProcessingJob.kind == JobKind.waveform_1s)
            )
        ).scalars().all()
        assert len(waveform_jobs) == 1


@pytest.mark.asyncio
async def test_nuke_does_not_touch_originals_or_other_derived(
    diag_client: AsyncClient,
    world: dict[str, object],
    tmp_data_root: Path,
) -> None:
    from video_explorer_common.storage import (
        ensure_derived_layout,
        ensure_incident_layout,
        originals_dir,
        waveform_path,
    )

    inc_a = world["inc_a"]  # type: ignore[index]
    v1 = world["v1"]  # type: ignore[index]

    ensure_derived_layout(inc_a.id, v1.id)
    waveform = waveform_path(inc_a.id, v1.id, "1s")
    waveform.write_bytes(b"WAVE-DATA")

    ensure_incident_layout(inc_a.id)
    original = originals_dir(inc_a.id) / "v1.mp4"
    original.write_bytes(b"ORIGINAL-BYTES")

    res = await diag_client.delete("/api/_diag/proxies")
    assert res.status_code == 200

    assert waveform.read_bytes() == b"WAVE-DATA"
    assert original.read_bytes() == b"ORIGINAL-BYTES"


@pytest.mark.asyncio
async def test_nuke_removes_orphaned_partial_files(
    diag_client: AsyncClient, world: dict[str, object]
) -> None:
    from video_explorer_common.storage import proxy_path

    v1 = world["v1"]  # type: ignore[index]
    inc_a = world["inc_a"]  # type: ignore[index]
    target = proxy_path(inc_a.id, v1.id)
    partial = target.parent / "proxy.partial.mp4"
    partial.write_bytes(b"PARTIAL")

    res = await diag_client.delete("/api/_diag/proxies")
    assert res.status_code == 200
    body = res.json()
    # files_removed counts target+partial for v1, plus v2 and v3.
    assert body["files_removed"] == 4
    assert not target.exists()
    assert not partial.exists()


@pytest.mark.asyncio
async def test_regenerate_creates_pending_proxy_job_after_nuke(
    diag_client: AsyncClient,
    world: dict[str, object],
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> None:
    from sqlalchemy import select

    v1 = world["v1"]  # type: ignore[index]

    nuke = await diag_client.delete("/api/_diag/proxies")
    assert nuke.status_code == 200

    res = await diag_client.post(f"/api/_diag/videos/{v1.id}/proxy/regenerate")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["job"]["kind"] == "proxy"
    assert body["job"]["status"] == "pending"
    assert body["job"]["progress"] == 0

    async with sessionmaker_() as session:
        rows = (
            await session.execute(
                select(ProcessingJob).where(
                    ProcessingJob.video_id == v1.id,
                    ProcessingJob.kind == JobKind.proxy,
                )
            )
        ).scalars().all()
        assert len(rows) == 1
        assert rows[0].status == JobStatus.pending


@pytest.mark.asyncio
async def test_regenerate_409_when_proxy_job_already_exists(
    diag_client: AsyncClient, world: dict[str, object]
) -> None:
    v1 = world["v1"]  # type: ignore[index]
    res = await diag_client.post(f"/api/_diag/videos/{v1.id}/proxy/regenerate")
    assert res.status_code == 409


@pytest.mark.asyncio
async def test_regenerate_404_for_unknown_video(diag_client: AsyncClient) -> None:
    res = await diag_client.post(f"/api/_diag/videos/{new_id()}/proxy/regenerate")
    assert res.status_code == 404
