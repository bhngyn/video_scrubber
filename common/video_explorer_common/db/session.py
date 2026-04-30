"""Async SQLAlchemy session with WAL pragmas and a busy timeout.

Both backend and worker call ``get_engine()`` / ``async_session()`` from here.
WAL is set on every new connection; SQLite forgets PRAGMAs across connections.
"""
from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from video_explorer_common.config import get_settings

_engine: AsyncEngine | None = None
_sessionmaker: async_sessionmaker[AsyncSession] | None = None


def get_engine() -> AsyncEngine:
    global _engine, _sessionmaker
    if _engine is not None:
        return _engine

    settings = get_settings()
    settings.db_path.parent.mkdir(parents=True, exist_ok=True)

    _engine = create_async_engine(
        settings.db_url(),
        echo=False,
        future=True,
        connect_args={"timeout": 30},
    )

    @event.listens_for(_engine.sync_engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection: Any, _: Any) -> None:
        cursor = dbapi_connection.cursor()
        # WAL allows many readers + one writer concurrently. Both backend and
        # worker open this DB; WAL is what makes that safe.
        cursor.execute("PRAGMA journal_mode=WAL;")
        cursor.execute("PRAGMA synchronous=NORMAL;")
        # 30s busy timeout matches connect_args["timeout"] above. Bulk
        # registrations + worker job updates + host-proxy HTTP claims/marks
        # can stack up; 5s isn't enough headroom and surfaces as
        # "database is locked" 500s in the UI.
        cursor.execute("PRAGMA busy_timeout=30000;")
        cursor.execute("PRAGMA foreign_keys=ON;")
        cursor.close()

    _sessionmaker = async_sessionmaker(
        _engine, expire_on_commit=False, class_=AsyncSession
    )
    return _engine


def session_factory() -> async_sessionmaker[AsyncSession]:
    if _sessionmaker is None:
        get_engine()
    assert _sessionmaker is not None
    return _sessionmaker


async def async_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency / generic generator for an async session."""
    if _sessionmaker is None:
        get_engine()
    assert _sessionmaker is not None
    async with _sessionmaker() as session:
        yield session
