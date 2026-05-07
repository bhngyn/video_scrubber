"""Foreign key on markers.category -> marker_categories.slug

Revision ID: 0011_marker_category_fk
Revises: 0010_originals_top_level
Create Date: 2026-05-03 00:01:00

CLAUDE.md production-readiness audit flagged this gap: ``Marker.category`` was
a free-form ``String(64)`` with no FK to ``marker_categories.slug``, so a typo
at create time silently rendered the marker with the default colour.

This migration:
1. Heals any existing markers whose ``category`` doesn't match a slug — they
   are rebound to the default ``amber`` slug. Without this, the FK creation
   would fail. The default is guaranteed to exist because migration 0002
   seeds it.
2. Adds the FK constraint with ``ON DELETE RESTRICT`` (deleting a category
   that's still in use is a 409 at the API layer; the DB enforces the same).
3. ``ON UPDATE CASCADE`` so renaming a slug from the Settings page propagates.
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op


revision: str = "0011_marker_category_fk"
down_revision: Union[str, None] = "0010_originals_top_level"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()

    # Heal orphans before adding the constraint.
    bind.exec_driver_sql(
        """
        UPDATE markers
        SET category = 'amber'
        WHERE category NOT IN (SELECT slug FROM marker_categories)
        """
    )

    with op.batch_alter_table("markers") as batch:
        batch.create_foreign_key(
            "fk_markers_category_marker_categories_slug",
            "marker_categories",
            ["category"],
            ["slug"],
            ondelete="RESTRICT",
            onupdate="CASCADE",
        )


def downgrade() -> None:
    with op.batch_alter_table("markers") as batch:
        batch.drop_constraint(
            "fk_markers_category_marker_categories_slug",
            type_="foreignkey",
        )
