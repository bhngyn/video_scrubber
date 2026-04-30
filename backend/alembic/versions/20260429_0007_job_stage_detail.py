"""processing_jobs: add stage + progress_detail

Revision ID: 0007_job_stage_detail
Revises: 0006_video_duplicate_of
Create Date: 2026-04-29 00:01:00

Two nullable text columns the worker uses to publish a human-readable
stage label and an optional fine-grained detail string while a job is
running. Surfaced via the existing per-video and per-incident SSE so the
UI can show "embedding 312/600 frames" instead of just "47%".
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0007_job_stage_detail"
down_revision: Union[str, None] = "0006_video_duplicate_of"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("processing_jobs") as batch:
        batch.add_column(sa.Column("stage", sa.String(64), nullable=True))
        batch.add_column(sa.Column("progress_detail", sa.String(128), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("processing_jobs") as batch:
        batch.drop_column("progress_detail")
        batch.drop_column("stage")
