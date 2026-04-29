"""marker categories

Revision ID: 0002_marker_categories
Revises: 0001_baseline
Create Date: 2026-04-28 00:01:00
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0002_marker_categories"
down_revision: Union[str, None] = "0001_baseline"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


SEED = (
    ("red", "Red", "#e5484d"),
    ("orange", "Orange", "#f76b15"),
    ("amber", "Amber", "#ffb224"),
    ("green", "Green", "#46a758"),
    ("cyan", "Cyan", "#4cc9f0"),
    ("blue", "Blue", "#3e63dd"),
    ("violet", "Violet", "#8e4ec6"),
    ("pink", "Pink", "#e93d82"),
)


def upgrade() -> None:
    table = op.create_table(
        "marker_categories",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("slug", sa.String(64), nullable=False, unique=True),
        sa.Column("label", sa.String(64), nullable=False),
        sa.Column("color", sa.String(16), nullable=False),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )

    now = datetime.now(timezone.utc)
    op.bulk_insert(
        table,
        [
            {
                "id": str(uuid.uuid4()),
                "slug": slug,
                "label": label,
                "color": color,
                "sort_order": idx,
                "created_at": now,
            }
            for idx, (slug, label, color) in enumerate(SEED)
        ],
    )


def downgrade() -> None:
    op.drop_table("marker_categories")
