"""video_phashes

Revision ID: 0004_video_phashes
Revises: 0003_assemblies
Create Date: 2026-04-28 00:03:00
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0004_video_phashes"
down_revision: Union[str, None] = "0003_assemblies"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "video_phashes",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "video_id",
            sa.String(36),
            sa.ForeignKey("videos.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        ),
        sa.Column("frame_number", sa.Integer(), nullable=False),
        sa.Column("seconds", sa.Float(), nullable=False),
        sa.Column("phash", sa.Integer(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("video_phashes")
