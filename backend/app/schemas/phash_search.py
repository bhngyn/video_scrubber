"""Schemas for cross-incident perceptual-hash reverse search.

The query is a single ``signed_int64`` pHash (matching the on-disk
representation in ``video_phashes.phash``); responses rank candidate
matches across every incident in the library by Hamming distance.
"""
from __future__ import annotations

from pydantic import BaseModel, Field


class PhashSearchHit(BaseModel):
    """One ranked match in a cross-incident phash search."""

    incident_id: str
    incident_name: str
    video_id: str
    original_filename: str
    frame_number: int
    seconds: float
    distance: int = Field(..., ge=0, le=64)


class PhashSearchResults(BaseModel):
    """Top-K ranked matches plus a few diagnostic fields."""

    threshold: int
    total_hashes_scanned: int
    elapsed_ms: int
    hits: list[PhashSearchHit]
