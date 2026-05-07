from __future__ import annotations

from pydantic import BaseModel, Field


class RepeatedSegmentBand(BaseModel):
    """One contiguous band of repeated content.

    A *band* collapses adjacent per-sample pHash matches into a frame range
    on each side, mirroring the scene-match band shape so the UI can render
    them with the same primitives. ``a_*`` references the earlier
    occurrence; ``b_*`` references the later one. For self-repeats both
    sides reference the same video; the panel is responsible for sorting
    the two ranges by start time.

    ``distance`` is the strongest (lowest) Hamming distance over all
    contributing per-sample pairs in the band; 0 = byte-identical pHash, 64
    = totally different. Anything above ~14 is mostly noise — the slider
    defaults to 8 to favour literal repeats over near-misses.
    """

    a_start_frame: int
    a_start_seconds: float
    a_end_frame: int
    a_end_seconds: float
    b_start_frame: int
    b_start_seconds: float
    b_end_frame: int
    b_end_seconds: float
    distance: int = Field(..., ge=0, le=64)


class RepeatedSegmentGroup(BaseModel):
    """All bands between a single ordered pair of videos.

    ``is_self`` is true exactly when ``video_a_id == video_b_id`` — split
    out as a separate flag so the UI can branch without re-comparing IDs.
    Cross-video groups have ``video_a_id < video_b_id`` lexicographically
    (canonical ordering, same as scene-matches).
    """

    video_a_id: str
    video_b_id: str
    is_self: bool
    bands: list[RepeatedSegmentBand]


class IncidentRepeatedSegments(BaseModel):
    incident_id: str
    threshold: int
    min_segment_seconds: float
    total_bands: int
    groups: list[RepeatedSegmentGroup]
