"""Move originals to top-level data/originals/<incident_id>/<filename>

Revision ID: 0010_originals_top_level
Revises: 0009_identities
Create Date: 2026-05-03 00:00:00

Originals previously lived at ``data/incidents/<incident_id>/originals/<file>``
which kept them inside the per-incident directory the worker mounts ``:rw``.
This migration moves them to ``data/originals/<incident_id>/<file>`` so that
docker-compose can layer a ``:ro`` bind-mount over just the originals tree on
the worker — CLAUDE.md hard rule 1: originals are never modified.

Idempotent: re-running on an already-migrated tree is a no-op. Files are
moved with shutil.move (atomic on the same filesystem); DB rows are rewritten
in the same transaction. If a file is missing on disk, the DB row is left
pointing at the new path anyway — the row is the source of truth, and the
ingest pipeline will simply fail loudly when it tries to read.
"""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Sequence, Union

from alembic import op


revision: str = "0010_originals_top_level"
down_revision: Union[str, None] = "0009_identities"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_LEGACY_SEGMENT = "/originals/"


def _data_root() -> Path:
    # Container path; the bind-mount root in docker-compose. Outside docker
    # tests can override DATA_ROOT to point at a tmp dir.
    import os

    return Path(os.environ.get("DATA_ROOT", "/data"))


def _move_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        # Already moved on a previous (interrupted) run. Drop the stale src
        # if it still exists so we converge on the new layout.
        if src.exists() and src.resolve() != dst.resolve():
            src.unlink()
        return
    if not src.exists():
        return
    shutil.move(str(src), str(dst))


def upgrade() -> None:
    bind = op.get_bind()
    rows = bind.exec_driver_sql(
        "SELECT id, incident_id, original_path FROM videos"
    ).fetchall()

    data_root = _data_root()
    legacy_originals_root = data_root / "incidents"
    new_originals_root = data_root / "originals"
    new_originals_root.mkdir(parents=True, exist_ok=True)

    for video_id, incident_id, original_path in rows:
        if original_path is None:
            continue
        # Match the legacy path shape to avoid rewriting unrelated absolute
        # paths some test harness might have left behind.
        legacy_prefix = (
            f"{legacy_originals_root}/{incident_id}/originals/"
        )
        if not original_path.startswith(legacy_prefix):
            continue
        filename = original_path[len(legacy_prefix):]
        new_path = new_originals_root / incident_id / filename

        _move_file(Path(original_path), new_path)

        bind.exec_driver_sql(
            "UPDATE videos SET original_path = :p WHERE id = :id",
            {"p": str(new_path), "id": video_id},
        )

    # Best-effort cleanup of now-empty legacy originals/ subdirectories.
    if legacy_originals_root.exists():
        for inc_dir in legacy_originals_root.iterdir():
            legacy_dir = inc_dir / "originals"
            if legacy_dir.exists() and not any(legacy_dir.iterdir()):
                try:
                    legacy_dir.rmdir()
                except OSError:
                    pass


def downgrade() -> None:
    bind = op.get_bind()
    rows = bind.exec_driver_sql(
        "SELECT id, incident_id, original_path FROM videos"
    ).fetchall()

    data_root = _data_root()
    new_originals_root = data_root / "originals"
    legacy_originals_root = data_root / "incidents"

    for video_id, incident_id, original_path in rows:
        if original_path is None:
            continue
        new_prefix = f"{new_originals_root}/{incident_id}/"
        if not original_path.startswith(new_prefix):
            continue
        filename = original_path[len(new_prefix):]
        legacy_path = legacy_originals_root / incident_id / "originals" / filename

        _move_file(Path(original_path), legacy_path)

        bind.exec_driver_sql(
            "UPDATE videos SET original_path = :p WHERE id = :id",
            {"p": str(legacy_path), "id": video_id},
        )
