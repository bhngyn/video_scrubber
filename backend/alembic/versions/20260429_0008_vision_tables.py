"""vision tables: frame embeddings, detections, worker heartbeats

Revision ID: 0008_vision_tables
Revises: 0007_job_stage_detail
Create Date: 2026-04-29 00:02:00

Adds the storage for the new ``vision`` ingest job: per-frame full-image
embeddings, per-box object detections (with their own embeddings), and a
worker-heartbeat table the Settings page reads to show whether the host
vision worker is alive.
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0008_vision_tables"
down_revision: Union[str, None] = "0007_job_stage_detail"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "video_frame_embeddings",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "video_id",
            sa.String(36),
            sa.ForeignKey("videos.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("frame_number", sa.Integer(), nullable=False),
        sa.Column("seconds", sa.Float(), nullable=False),
        sa.Column("encoder", sa.String(64), nullable=False),
        sa.Column("embedding", sa.LargeBinary(), nullable=False),
    )
    op.create_index(
        "ix_video_frame_embeddings_video_id",
        "video_frame_embeddings",
        ["video_id"],
    )
    op.create_index(
        "ix_video_frame_embeddings_encoder",
        "video_frame_embeddings",
        ["encoder"],
    )

    op.create_table(
        "video_detections",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "video_id",
            sa.String(36),
            sa.ForeignKey("videos.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("frame_number", sa.Integer(), nullable=False),
        sa.Column("seconds", sa.Float(), nullable=False),
        sa.Column("class_name", sa.String(64), nullable=False),
        sa.Column("confidence", sa.Float(), nullable=False),
        sa.Column("bbox_x", sa.Float(), nullable=False),
        sa.Column("bbox_y", sa.Float(), nullable=False),
        sa.Column("bbox_w", sa.Float(), nullable=False),
        sa.Column("bbox_h", sa.Float(), nullable=False),
        sa.Column("encoder", sa.String(64), nullable=False),
        sa.Column("embedding", sa.LargeBinary(), nullable=False),
    )
    op.create_index(
        "ix_video_detections_video_id", "video_detections", ["video_id"]
    )
    op.create_index(
        "ix_video_detections_class_name", "video_detections", ["class_name"]
    )
    op.create_index(
        "ix_video_detections_encoder", "video_detections", ["encoder"]
    )

    op.create_table(
        "worker_heartbeats",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("worker_kind", sa.String(32), nullable=False),
        sa.Column("host", sa.String(128), nullable=False),
        sa.Column("pid", sa.Integer(), nullable=True),
        sa.Column(
            "started_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.current_timestamp(),
        ),
        sa.Column(
            "last_seen_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.current_timestamp(),
        ),
        sa.Column("info", sa.Text(), nullable=True),
    )
    op.create_index(
        "ix_worker_heartbeats_worker_kind",
        "worker_heartbeats",
        ["worker_kind"],
    )
    op.create_index(
        "ix_worker_heartbeats_last_seen_at",
        "worker_heartbeats",
        ["last_seen_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_worker_heartbeats_last_seen_at", table_name="worker_heartbeats")
    op.drop_index("ix_worker_heartbeats_worker_kind", table_name="worker_heartbeats")
    op.drop_table("worker_heartbeats")
    op.drop_index("ix_video_detections_encoder", table_name="video_detections")
    op.drop_index("ix_video_detections_class_name", table_name="video_detections")
    op.drop_index("ix_video_detections_video_id", table_name="video_detections")
    op.drop_table("video_detections")
    op.drop_index(
        "ix_video_frame_embeddings_encoder", table_name="video_frame_embeddings"
    )
    op.drop_index(
        "ix_video_frame_embeddings_video_id", table_name="video_frame_embeddings"
    )
    op.drop_table("video_frame_embeddings")
