"""Test fixtures: in-memory SQLite + dependency-overridden FastAPI app.

This is the first DB-backed test in the repo, so it also establishes the
pattern: per-test fresh schema via Base.metadata.create_all + alembic seed,
no shared state.
"""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator
from datetime import datetime, timezone

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from video_explorer_common.config import get_settings
from video_explorer_common.db.models import Base, MarkerCategory, new_id
from video_explorer_common.db.session import async_session as real_async_session


@pytest.fixture(autouse=True)
def _enable_diagnostics(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """All backend tests run with diagnostics enabled.

    The production default for ENABLE_DIAGNOSTICS / DEV_INGEST_FROM_PATH was
    flipped to ``False`` in the public-release commit so a colleague
    unpacking the dist tarball is safe without editing ``.env``. Tests, by
    contrast, are dev environment — they exercise diag and host-internal
    endpoints (``/api/_diag/*``, ``/api/_internal/host-*/``) which all gate
    on this flag and would otherwise return 404. Enabling here once keeps
    individual tests free of boilerplate.
    """
    monkeypatch.setenv("ENABLE_DIAGNOSTICS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


# Default seed mirrors the alembic migration so tests cover the live behaviour.
DEFAULT_SEED = (
    ("red", "Red", "#e5484d"),
    ("orange", "Orange", "#f76b15"),
    ("amber", "Amber", "#ffb224"),
    ("green", "Green", "#46a758"),
    ("cyan", "Cyan", "#4cc9f0"),
    ("blue", "Blue", "#3e63dd"),
    ("violet", "Violet", "#8e4ec6"),
    ("pink", "Pink", "#e93d82"),
)


@pytest.fixture(scope="session")
def event_loop() -> Iterator[asyncio.AbstractEventLoop]:
    loop = asyncio.new_event_loop()
    yield loop
    loop.close()


@pytest_asyncio.fixture
async def engine() -> AsyncIterator[AsyncEngine]:
    eng = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with eng.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    yield eng
    await eng.dispose()


@pytest_asyncio.fixture
async def sessionmaker_(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


@pytest_asyncio.fixture
async def seeded(sessionmaker_: async_sessionmaker[AsyncSession]) -> None:
    """Insert the default 8 marker categories — matches the alembic seed."""
    now = datetime.now(timezone.utc)
    async with sessionmaker_() as session:
        for idx, (slug, label, color) in enumerate(DEFAULT_SEED):
            session.add(
                MarkerCategory(
                    id=new_id(),
                    slug=slug,
                    label=label,
                    color=color,
                    sort_order=idx,
                    created_at=now,
                )
            )
        await session.commit()


@pytest_asyncio.fixture
async def client(
    sessionmaker_: async_sessionmaker[AsyncSession],
) -> AsyncIterator[AsyncClient]:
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
