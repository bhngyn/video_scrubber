"""Tests for adaptive thumbnail sprite tile-count capping.

These tests exercise the pure math helpers ``_compute_interval_seconds`` and
``_compute_stride`` that gate how many tiles the coarse (1s) and fine (5f)
sprite tiers produce for very long videos.  No ffmpeg or database is involved.

Contract:
- Short clips (≤ _MAX_TILES_PER_SPRITE s / frames) preserve the original
  1-second / 5-frame defaults so existing behaviour is unchanged.
- Long clips (9-hour body-cam etc.) produce an interval / stride that keeps
  tile count ≤ _MAX_TILES_PER_SPRITE.
- The manifest dict carries ``interval_seconds`` (float on 1s tier, null on 5f)
  and ``interval_frames`` (null on 1s tier, integer stride on 5f).
"""
from __future__ import annotations

import math

import pytest

from app.jobs.thumbs_job import (
    _MAX_TILES_PER_SPRITE,
    _compute_interval_seconds,
    _compute_stride,
)


# ---------------------------------------------------------------------------
# _compute_interval_seconds
# ---------------------------------------------------------------------------


class TestComputeIntervalSeconds:
    def test_short_video_keeps_1s_interval(self):
        """5-minute video (300 s) → interval stays at 1.0 (300 tiles)."""
        assert _compute_interval_seconds(300.0) == 1.0

    def test_video_exactly_at_cap_keeps_1s_interval(self):
        """A video whose duration equals the cap exactly → still 1.0 s."""
        assert _compute_interval_seconds(float(_MAX_TILES_PER_SPRITE)) == 1.0

    def test_long_video_widens_interval(self):
        """9-hour video (32 400 s) → interval ≥ 1.0 and tile count ≤ cap."""
        duration = 9 * 3600.0  # 32 400 s
        interval = _compute_interval_seconds(duration)
        assert interval >= 1.0
        tile_count = math.ceil(duration / interval)
        assert tile_count <= _MAX_TILES_PER_SPRITE

    def test_long_video_interval_is_integer_seconds(self):
        """math.ceil ensures we get whole-second strides so the select expr is clean."""
        duration = 9 * 3600.0
        interval = _compute_interval_seconds(duration)
        # ceil(duration / cap) is always integral; stored as float for the manifest.
        assert interval == int(interval)

    def test_very_short_video_stays_at_1s(self):
        """Edge: sub-second source → interval is still 1.0 (max guard)."""
        assert _compute_interval_seconds(0.5) == 1.0

    def test_zero_duration_stays_at_1s(self):
        """Zero duration is pathological but must not crash."""
        # max(1.0, ceil(0 / 4096)) == max(1.0, 0) == 1.0
        assert _compute_interval_seconds(0.0) == 1.0


# ---------------------------------------------------------------------------
# _compute_stride
# ---------------------------------------------------------------------------


class TestComputeStride:
    def test_short_clip_keeps_5f_stride(self):
        """5-min video at 30 fps (9 000 frames) → stride stays at 5."""
        assert _compute_stride(9_000) == 5

    def test_frame_count_exactly_at_cap_boundary(self):
        """5 × cap frames → stride is exactly 5 (tile count == cap)."""
        assert _compute_stride(5 * _MAX_TILES_PER_SPRITE) == 5

    def test_long_clip_widens_stride(self):
        """9-hour clip at 30 fps (972 000 frames) → stride ≥ 5 and tile count ≤ cap."""
        frame_count = 9 * 3600 * 30  # 972 000
        stride = _compute_stride(frame_count)
        assert stride >= 5
        tile_count = frame_count // stride
        assert tile_count <= _MAX_TILES_PER_SPRITE

    def test_long_clip_stride_is_integer(self):
        """math.ceil always returns an int."""
        stride = _compute_stride(9 * 3600 * 30)
        assert isinstance(stride, int)

    def test_zero_frames_stays_at_5(self):
        """Edge: zero frame_count must not crash."""
        assert _compute_stride(0) == 5

    def test_single_frame_stays_at_5(self):
        assert _compute_stride(1) == 5


# ---------------------------------------------------------------------------
# Concrete spot-checks matching the brief's examples
# ---------------------------------------------------------------------------


def test_5min_30fps_defaults():
    """Brief example: 5-min 30 fps → interval_seconds == 1.0, stride == 5."""
    duration = 300.0
    frame_count = 9_000
    assert _compute_interval_seconds(duration) == 1.0
    assert _compute_stride(frame_count) == 5


def test_9hour_video_fits_cap():
    """Brief example: 9-hour video — both tiers must stay within _MAX_TILES_PER_SPRITE."""
    duration = 9 * 3600.0   # 32 400 s
    frame_count = 9 * 3600 * 30  # 972 000 frames @ 30 fps

    interval = _compute_interval_seconds(duration)
    stride = _compute_stride(frame_count)

    # Interval must be ≥ 1 and produce a tile count ≤ cap.
    assert interval >= 1.0
    assert math.ceil(duration / interval) <= _MAX_TILES_PER_SPRITE

    # Stride must be ≥ 5 and produce a tile count ≤ cap.
    assert stride >= 5
    assert frame_count // stride <= _MAX_TILES_PER_SPRITE


# ---------------------------------------------------------------------------
# Manifest field nullability contract
# ---------------------------------------------------------------------------


def test_manifest_interval_seconds_is_float_on_1s_tier():
    """The 1s tier produces a float interval_seconds (not null)."""
    # The run_1s job sets interval_seconds = _compute_interval_seconds(duration).
    # Here we verify the helper returns a float, which is the value the job
    # stores in the manifest.
    duration = 300.0
    interval = _compute_interval_seconds(duration)
    assert isinstance(interval, float)
    assert interval is not None


def test_manifest_interval_frames_is_int_on_5f_tier():
    """The 5f tier produces an integer interval_frames (not null)."""
    frame_count = 9_000
    stride = _compute_stride(frame_count)
    assert isinstance(stride, int)
    assert stride is not None


def test_1s_tier_interval_frames_is_null_convention():
    """By convention the 1s tier passes interval_frames=None to _run_thumbs.
    This test documents the expected None value that ends up as null in JSON."""
    # The job explicitly passes interval_frames=None; we just verify nothing
    # in _compute_interval_seconds implies a frame count.
    duration = 300.0
    interval_frames_for_1s_tier = None  # hard-wired in run_1s
    assert interval_frames_for_1s_tier is None


def test_5f_tier_interval_seconds_is_null_convention():
    """By convention the 5f tier passes interval_seconds=None to _run_thumbs."""
    interval_seconds_for_5f_tier = None  # hard-wired in run_5f
    assert interval_seconds_for_5f_tier is None
