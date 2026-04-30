"""marker category icon

Revision ID: 0005_marker_category_icon
Revises: 0004_video_phashes
Create Date: 2026-04-28 00:04:00
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0005_marker_category_icon"
down_revision: Union[str, None] = "0004_video_phashes"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("marker_categories") as batch:
        batch.add_column(sa.Column("icon", sa.String(32), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("marker_categories") as batch:
        batch.drop_column("icon")
