"""assemblies

Revision ID: 0003_assemblies
Revises: 0002_marker_categories
Create Date: 2026-04-28 00:02:00
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0003_assemblies"
down_revision: Union[str, None] = "0002_marker_categories"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "assemblies",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "incident_id",
            sa.String(36),
            sa.ForeignKey("incidents.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        ),
        sa.Column("name", sa.String(255), nullable=False, server_default=""),
        sa.Column("frame_rate", sa.Float(), nullable=False, server_default="24.0"),
        sa.Column("ntsc", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )

    op.create_table(
        "assembly_segments",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "assembly_id",
            sa.String(36),
            sa.ForeignKey("assemblies.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        ),
        sa.Column(
            "video_id",
            sa.String(36),
            sa.ForeignKey("videos.id", ondelete="RESTRICT"),
            nullable=False,
            index=True,
        ),
        sa.Column("source_in_frame", sa.Integer(), nullable=False),
        sa.Column("source_out_frame", sa.Integer(), nullable=False),
        sa.Column("track_index", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("sequence_start_frame", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("label", sa.String(255), nullable=False, server_default=""),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("assembly_segments")
    op.drop_table("assemblies")
