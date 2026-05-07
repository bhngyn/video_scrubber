from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.config import Settings, get_settings
from video_explorer_common.db.session import async_session

router = APIRouter()

# The alembic revision the host workers (scripts/proxy_worker_host.py,
# scripts/vision_worker_host.py) and any external integrators are tested
# against. Bumped whenever a migration in this repo changes a column those
# clients depend on. The /api/version endpoint exposes both the *current*
# schema rev (live, from alembic_version) and the *expected* one (this
# constant) so a mismatch is a single field comparison on the client side.
EXPECTED_SCHEMA_REV = "0011_marker_category_fk"


@router.get("/health")
async def health() -> dict[str, bool]:
    return {"ok": True}


@router.get("/flags")
async def flags(settings: Settings = Depends(get_settings)) -> dict[str, bool]:
    """Public-safe feature flags the frontend reads to gate UI.

    Hides the dev-only path-ingest controls when ``DEV_INGEST_FROM_PATH=0``
    so a hardened install never shows ingest UI that the API will reject
    with 403. Defense-in-depth — backend already enforces the gate.
    """
    return {
        "dev_ingest_from_path": settings.dev_ingest_from_path,
        "diagnostics_enabled": settings.enable_diagnostics,
    }


@router.get("/version")
async def version(
    session: AsyncSession = Depends(async_session),
) -> dict[str, str | None]:
    """API + schema version, for host workers and integrators.

    Host scripts (proxy / vision) speak HTTP only and don't read the schema
    directly, but they do depend on the API+column contract. They poll this
    endpoint at startup and fail fast if the live schema rev diverges from
    the constant they were tested against. Saves a debugging session when
    a migration lands and a long-running launchd worker is still on the
    old client code.
    """
    res = await session.execute(text("SELECT version_num FROM alembic_version"))
    row = res.first()
    live_rev = row[0] if row else None
    return {
        "api_version": "0.1.0",
        "schema_rev": live_rev,
        "expected_schema_rev": EXPECTED_SCHEMA_REV,
    }
