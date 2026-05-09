"""Tests for phash sample-second selection.

Frame-level hashing + DB persistence are exercised by the integration smoke
flow (docker compose + real videos); these unit tests cover the deterministic
math: scene-boundary sampling, the every-N-second floor, and the cap.
"""
from __future__ import annotations

from app.jobs.phash_job import (
    MAX_SAMPLES_PER_VIDEO,
    PHASH_FLOOR_INTERVAL_S,
    SCENE_THRESHOLD,
    select_sample_seconds,
)


def test_empty_motion_emits_floor_only():
    """No scene-change signal but a 60s clip still gets coverage."""
    out = select_sample_seconds(motion_samples=None, duration=60.0)
    # Floor every 10s plus head/tail = 0, 10, 20, 30, 40, 50, 59.
    assert 0 in out
    assert 59 in out
    assert all(0 <= s <= 59 for s in out)
    # Every gap ≤ floor_interval.
    for a, b in zip(out, out[1:]):
        assert b - a <= PHASH_FLOOR_INTERVAL_S + 1, (a, b)


def test_zero_duration_emits_nothing():
    assert select_sample_seconds([], 0.0) == []
    assert select_sample_seconds(None, 0.0) == []


def test_scene_boundaries_are_sampled():
    motion = [0.0] * 30
    motion[5] = 0.8     # above threshold
    motion[12] = 0.9
    motion[20] = 0.1    # below threshold — ignored
    out = select_sample_seconds(motion, 30.0)
    assert 5 in out
    assert 12 in out
    assert 20 not in out  # below threshold


def test_scene_threshold_boundary_is_inclusive():
    motion = [0.0] * 5
    motion[2] = SCENE_THRESHOLD  # exactly the threshold counts as a hit
    out = select_sample_seconds(motion, 5.0)
    assert 2 in out


def test_head_and_tail_always_present():
    """Even if motion is dead-flat, the first and last seconds are sampled."""
    out = select_sample_seconds([0.0] * 5, 5.0)
    assert 0 in out
    assert 4 in out


def test_floor_fills_gaps_between_scene_boundaries():
    """A 60s gap with no motion should pick up floor samples."""
    motion = [0.0] * 70
    motion[5] = 1.0
    motion[65] = 1.0
    out = select_sample_seconds(motion, 70.0)
    # No gap exceeds the floor by more than 1s of rounding.
    for a, b in zip(out, out[1:]):
        assert b - a <= PHASH_FLOOR_INTERVAL_S + 1, (a, b)


def test_sample_cap_thins_excessive_motion():
    """A motion-rich clip far longer than the cap is thinned, not refused."""
    duration = MAX_SAMPLES_PER_VIDEO * 4
    motion = [1.0] * duration  # every second is a scene boundary
    out = select_sample_seconds(motion, float(duration))
    assert len(out) == MAX_SAMPLES_PER_VIDEO
    # Output stays sorted and within range.
    assert out == sorted(out)
    assert all(0 <= s < duration for s in out)


def test_output_is_sorted_and_unique():
    motion = [0.0] * 30
    motion[3] = 0.9
    motion[5] = 0.9
    motion[20] = 0.9
    out = select_sample_seconds(motion, 30.0)
    assert out == sorted(out)
    assert len(out) == len(set(out))


def test_sub_second_clip_samples_only_second_zero():
    """Half-second clip — int(0.5)=0 means last second is 0; expect [0]."""
    assert select_sample_seconds(None, 0.5) == [0]


def test_one_second_clip_samples_only_second_zero():
    """Exactly 1.0s — last = max(0, 1-1) = 0. No second 1 to sample."""
    assert select_sample_seconds(None, 1.0) == [0]


def test_two_second_clip_samples_head_and_tail():
    """At 2.0s the last full second is index 1, so head + tail are 0 and 1."""
    assert select_sample_seconds(None, 2.0) == [0, 1]


def test_short_clip_with_motion_keeps_scene_samples():
    """Even a 5s clip should record motion-driven samples alongside head/tail."""
    motion = [0.0] * 5
    motion[2] = 0.9
    out = select_sample_seconds(motion, 5.0)
    assert out == [0, 2, 4]


def test_clip_at_floor_interval_skips_extra_floor():
    """Gap exactly equal to the floor interval should NOT inject an extra
    sample — the existing tail already sits at the boundary."""
    out = select_sample_seconds(None, 11.0)  # head=0, tail=10, gap=10 == floor
    assert out == [0, 10]


def test_negative_duration_emits_nothing():
    """Defensive: a corrupt duration value shouldn't produce samples."""
    assert select_sample_seconds(None, -1.0) == []
    assert select_sample_seconds([0.5], -42.0) == []
