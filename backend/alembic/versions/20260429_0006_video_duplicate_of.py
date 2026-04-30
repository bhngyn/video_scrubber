"""video duplicate_of_video_id + index on original_hash

Revision ID: 0006_video_duplicate_of
Revises: 0005_marker_category_icon
Create Date: 2026-04-29 00:00:00

Adds the cross-incident dedup field. Backfills it from existing videos so
the chip lights up immediately on upgrade rather than waiting for the next
hash job to run.
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0006_video_duplicate_of"
down_revision: Union[str, None] = "0005_marker_category_icon"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # batch_alter_table is required for SQLite. The FK constraint must be
    # named explicitly — alembic's batch mode rejects unnamed constraints
    # because it can't reference them when rebuilding the table.
    with op.batch_alter_table("videos") as batch:
        batch.add_column(
            sa.Column(
                "duplicate_of_video_id",
                sa.String(36),
                sa.ForeignKey(
                    "videos.id",
                    name="fk_videos_duplicate_of_video_id",
                    ondelete="SET NULL",
                ),
                nullable=True,
            )
        )
    # SQLite needs IF NOT EXISTS because the model declared
    # ``index=True`` on ``original_hash`` and ``duplicate_of_video_id`` —
    # autogenerate-style creation can collide with the implicit index that
    # batch_alter_table emits on the FK column.
    op.create_index(
        "ix_videos_original_hash",
        "videos",
        ["original_hash"],
        unique=False,
        if_not_exists=True,
    )
    op.create_index(
        "ix_videos_duplicate_of_video_id",
        "videos",
        ["duplicate_of_video_id"],
        unique=False,
        if_not_exists=True,
    )

    # Backfill: for every video with a hash, point at the earliest other
    # video sharing that hash. UPDATE…FROM-style subquery; SQLite doesn't
    # support correlated UPDATE…FROM cleanly, so use a plain correlated
    # subquery in the SET clause. Skip videos whose hash isn't shared.
    op.execute(
        """
        UPDATE videos AS v
           SET duplicate_of_video_id = (
                SELECT v2.id
                  FROM videos AS v2
                 WHERE v2.original_hash = v.original_hash
                   AND v2.id != v.id
                   AND v2.created_at < v.created_at
              ORDER BY v2.created_at ASC, v2.id ASC
                 LIMIT 1
           )
         WHERE v.original_hash IS NOT NULL
        """
    )


def downgrade() -> None:
    op.drop_index("ix_videos_duplicate_of_video_id", table_name="videos")
    op.drop_index("ix_videos_original_hash", table_name="videos")
    with op.batch_alter_table("videos") as batch:
        batch.drop_column("duplicate_of_video_id")
