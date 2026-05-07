"""Band-collapse helpers shared between similarity services.

A *band* is a contiguous cluster of per-sample matches whose A-times and
B-times both lie within ``BAND_GAP_S`` of the cluster's running envelope.
Multiple services (cross-camera scene matching via DINOv2, repeated-segment
detection via pHash) need exactly the same collapse logic, just with
different upstream similarity metrics, so the routine lives here as a
metric-agnostic primitive that returns plain ``dict`` records.

Distance semantics: callers feed in a non-negative ``distance`` per pair
where lower = stronger match. The collapser tracks ``min(distance)`` per
band as the band's strength. Callers convert to wire similarity at their
schema boundary (e.g. cosine path uses ``1 - dist``; Hamming path passes
the integer through unchanged).

Bridge fusion: a pair within tolerance of *more than one* existing band
implies those bands describe the same underlying moment and must fuse.
Greedy first-match-wins gets bridges wrong — we explicitly fuse all
touched bands and absorb the new pair into the union.
"""
from __future__ import annotations

# Sample adjacency tolerance (seconds). Two raw matches whose a-times AND
# b-times both lie within ``BAND_GAP_S`` of a band's envelope join that
# band. Tuned for the shared phash/vision sampler cadence (motion-driven +
# every-10s floor) — anything tighter would over-split static moments,
# anything looser would over-fuse genuinely distinct repeats.
BAND_GAP_S = 2.0


def _band_contains_point(band: dict, a_secs: float, b_secs: float) -> bool:
    in_a = (
        band["a_start_secs"] - BAND_GAP_S <= a_secs <= band["a_end_secs"] + BAND_GAP_S
    )
    in_b = (
        band["b_start_secs"] - BAND_GAP_S <= b_secs <= band["b_end_secs"] + BAND_GAP_S
    )
    return in_a and in_b


def _extend_band(
    band: dict,
    a_frame: int,
    a_secs: float,
    b_frame: int,
    b_secs: float,
    dist: float,
) -> None:
    if a_secs < band["a_start_secs"]:
        band["a_start_secs"] = a_secs
        band["a_start_frame"] = a_frame
    if a_secs > band["a_end_secs"]:
        band["a_end_secs"] = a_secs
        band["a_end_frame"] = a_frame
    if b_secs < band["b_start_secs"]:
        band["b_start_secs"] = b_secs
        band["b_start_frame"] = b_frame
    if b_secs > band["b_end_secs"]:
        band["b_end_secs"] = b_secs
        band["b_end_frame"] = b_frame
    band["distance"] = min(band["distance"], dist)


def _merge_two_bands(target: dict, other: dict) -> None:
    if other["a_start_secs"] < target["a_start_secs"]:
        target["a_start_secs"] = other["a_start_secs"]
        target["a_start_frame"] = other["a_start_frame"]
    if other["a_end_secs"] > target["a_end_secs"]:
        target["a_end_secs"] = other["a_end_secs"]
        target["a_end_frame"] = other["a_end_frame"]
    if other["b_start_secs"] < target["b_start_secs"]:
        target["b_start_secs"] = other["b_start_secs"]
        target["b_start_frame"] = other["b_start_frame"]
    if other["b_end_secs"] > target["b_end_secs"]:
        target["b_end_secs"] = other["b_end_secs"]
        target["b_end_frame"] = other["b_end_frame"]
    target["distance"] = min(target["distance"], other["distance"])


def collapse_bands(
    raw: list[tuple[int, float, int, float, float]],
) -> list[dict]:
    """Collapse per-sample matches into bands.

    ``raw`` rows are ``(a_frame, a_seconds, b_frame, b_seconds, distance)``.
    Callers should pre-sort by ``(a_seconds, b_seconds)`` so band insertion
    is stable across runs. Returns a list of band dicts with the keys:

    - ``a_start_frame`` / ``a_start_secs`` / ``a_end_frame`` / ``a_end_secs``
    - ``b_start_frame`` / ``b_start_secs`` / ``b_end_frame`` / ``b_end_secs``
    - ``distance`` (the minimum-distance pair in the band)

    Each caller converts the dicts to its own schema. Keeping the dict shape
    schema-agnostic means scene-matches (cosine) and repeated-segments
    (Hamming) share this routine without coupling to either schema.
    """
    if not raw:
        return []
    bands: list[dict] = []
    for a_frame, a_secs, b_frame, b_secs, dist in raw:
        # All bands the pair could plausibly join.
        touching_idx = [
            i for i, band in enumerate(bands)
            if _band_contains_point(band, a_secs, b_secs)
        ]
        if not touching_idx:
            bands.append({
                "a_start_frame": a_frame,
                "a_start_secs": a_secs,
                "a_end_frame": a_frame,
                "a_end_secs": a_secs,
                "b_start_frame": b_frame,
                "b_start_secs": b_secs,
                "b_end_frame": b_frame,
                "b_end_secs": b_secs,
                "distance": dist,
            })
            continue
        # Fuse all touched bands into the first one, then absorb the pair.
        primary = bands[touching_idx[0]]
        for i in touching_idx[1:]:
            _merge_two_bands(primary, bands[i])
        # Drop the now-merged secondaries (in reverse so indices stay valid).
        for i in sorted(touching_idx[1:], reverse=True):
            del bands[i]
        _extend_band(primary, a_frame, a_secs, b_frame, b_secs, dist)
    return bands


__all__ = ["BAND_GAP_S", "collapse_bands"]
