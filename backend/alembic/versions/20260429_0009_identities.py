"""identities, identity_members, identity_exclusions

Revision ID: 0009_identities
Revises: 0008_vision_tables
Create Date: 2026-04-29 00:03:00

User-curated identity tables that sit on top of video_detections from
phase 4. The auto-clusterer suggests groupings; the user adopts them
into identities + records exclusions for the rejects.
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0009_identities"
down_revision: Union[str, None] = "0008_vision_tables"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "identities",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "incident_id",
            sa.String(36),
            sa.ForeignKey("incidents.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("label", sa.String(120), nullable=False),
        sa.Column("kind", sa.String(32), nullable=False, server_default="person"),
        sa.Column("notes", sa.Text(), nullable=False, server_default=""),
        sa.Column("color", sa.String(16), nullable=False, server_default="#5b8def"),
        sa.Column("locked", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.current_timestamp(),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.current_timestamp(),
        ),
    )
    op.create_index("ix_identities_incident_id", "identities", ["incident_id"])

    op.create_table(
        "identity_members",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "identity_id",
            sa.String(36),
            sa.ForeignKey("identities.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "detection_id",
            sa.Integer(),
            sa.ForeignKey("video_detections.id", ondelete="CASCADE"),
            nullable=False,
            unique=True,
        ),
        sa.Column("source", sa.String(16), nullable=False, server_default="manual"),
        sa.Column("confidence", sa.Float(), nullable=False, server_default="1.0"),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.current_timestamp(),
        ),
    )
    op.create_index(
        "ix_identity_members_identity_id", "identity_members", ["identity_id"]
    )
    op.create_index(
        "ix_identity_members_detection_id", "identity_members", ["detection_id"]
    )

    op.create_table(
        "identity_exclusions",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "identity_id",
            sa.String(36),
            sa.ForeignKey("identities.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "detection_id",
            sa.Integer(),
            sa.ForeignKey("video_detections.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.current_timestamp(),
        ),
    )
    op.create_index(
        "ix_identity_exclusions_identity_id",
        "identity_exclusions",
        ["identity_id"],
    )
    op.create_index(
        "ix_identity_exclusions_detection_id",
        "identity_exclusions",
        ["detection_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_identity_exclusions_detection_id", table_name="identity_exclusions")
    op.drop_index("ix_identity_exclusions_identity_id", table_name="identity_exclusions")
    op.drop_table("identity_exclusions")
    op.drop_index("ix_identity_members_detection_id", table_name="identity_members")
    op.drop_index("ix_identity_members_identity_id", table_name="identity_members")
    op.drop_table("identity_members")
    op.drop_index("ix_identities_incident_id", table_name="identities")
    op.drop_table("identities")
