"""Audio cross-correlation sync candidates.

Pair-wise FFT cross-correlation over the existing 100ms waveform peaks.
Surfaces likely sync offsets between videos that overlap in time
(e.g. two phones at the same scene, two body cams side by side).

Granularity is 100ms — about 3 frames at 30fps, 6 at 60fps. That's
plenty as a starting point for the existing SnapBanner workflow on the
SyncReview page; the user fine-tunes from there with arrow keys.

Posture: brute-force pairs. At v1 scale (single-incident, 5-20 videos)
the cost is sub-second. If incidents grow much larger, narrow the
candidate-pair set first by checking duration overlap or a coarser
bucket size.

The waveform binary format is documented in
``common/video_explorer_common/ingest/waveform.py``. We respect the
header's bucket size so the math is correct even if the ingest tier
changes later.
"""
from __future__ import annotations

import struct
import time
from dataclasses import dataclass

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from video_explorer_common.db.models import Video
from video_explorer_common.ingest.waveform import HEADER_LEN, parse_header
from video_explorer_common.storage import waveform_path


# Minimum normalized correlation peak for a candidate to surface. Below
# this, the cross-correlation looks like noise. Tuned to be loose: false
# positives on the SyncReview page are easy to dismiss; missing a real
# overlap is more costly.
DEFAULT_PEAK_THRESHOLD = 0.30

# How many top peaks per pair to keep. Most pairs will only have one
# meaningful peak (audio overlap is usually contiguous); two peaks
# means there's a non-overlapping repeat in one of the clips, which is
# worth surfacing.
TOP_K_PER_PAIR = 2


@dataclass(slots=True)
class AudioSyncCandidate:
    video_a_id: str
    video_b_id: str
    # Offset in seconds: how many seconds B should be shifted FORWARD
    # to align with A. Negative means B starts before A.
    offset_seconds: float
    # Same offset converted via A's source fps; the SyncReview page's
    # snap math uses frames as canonical.
    offset_frames: int
    confidence: float  # 0..1 normalized peak height


def _load_envelope(
    incident_id: str, video_id: str, resolution: str = "100ms"
) -> tuple[np.ndarray, float] | None:
    """Read a waveform .bin and return (envelope, bucket_seconds).

    Envelope is mono, max(|min|, |max|) per bucket as float32 in [0, 1].
    Returns None if the file is missing or unreadable — callers treat it
    as "not eligible for audio sync".
    """
    path = waveform_path(incident_id, video_id, resolution)
    if not path.exists():
        return None
    try:
        data = path.read_bytes()
        head = parse_header(data[:HEADER_LEN])
        nbuckets = int(head["num_buckets"])
        channels = int(head["channels"])
        bucket_samples = int(head["bucket_samples"])
        sample_rate = int(head["sample_rate"])
        if nbuckets == 0 or sample_rate == 0:
            return None
    except (ValueError, struct.error):
        return None

    pairs_count = nbuckets * channels
    pairs_blob = data[HEADER_LEN : HEADER_LEN + pairs_count * 4]
    if len(pairs_blob) != pairs_count * 4:
        return None
    arr = np.frombuffer(pairs_blob, dtype="<i2").reshape(nbuckets, channels, 2)
    # Per-channel envelope = max(|min|, |max|); mono via mean across channels.
    env_per_chan = np.maximum(np.abs(arr[:, :, 0]), np.abs(arr[:, :, 1]))
    env = env_per_chan.mean(axis=1).astype(np.float32)
    # Normalize to [0, 1].
    peak = float(env.max())
    if peak > 0:
        env = env / peak
    bucket_seconds = bucket_samples / sample_rate
    return env, bucket_seconds


def _cross_correlate(
    env_a: np.ndarray, env_b: np.ndarray
) -> tuple[int, float]:
    """Return (lag_in_buckets, normalized_peak).

    Positive lag: B starts ``lag`` buckets after A.
    Negative lag: B starts ``-lag`` buckets before A.

    Implemented via FFT for O(N log N). For the v1 ceiling (10 minutes
    of audio at 100ms = 6000 samples) the FFT is microseconds.
    """
    # Pad to a common length and zero-mean both signals so DC drift
    # doesn't dominate the correlation.
    a = env_a - env_a.mean()
    b = env_b - env_b.mean()
    n = len(a) + len(b) - 1
    # Round up to a power of two for slightly faster FFT, but np.fft is
    # fine without it; keep the natural length.
    A = np.fft.rfft(a, n=n)
    B = np.fft.rfft(b, n=n)
    corr = np.fft.irfft(A * np.conj(B), n=n)
    # ``irfft(A * conj(B))`` produces circular cross-correlation;
    # zero-padding to ``n = len(a) + len(b) - 1`` makes it equal the
    # linear cross-correlation. The result's index k holds the value
    # for lag k when k <= n//2, and lag (k - n) for the wrapped negative
    # range. (Sign convention: corr[k] = sum_t a[t] * b[t-k]; positive
    # k means b is delayed relative to a.)
    peak_idx = int(np.argmax(corr))
    lag = peak_idx if peak_idx <= n // 2 else peak_idx - n
    # Normalize by the geometric mean of zero-lag autocorrelations so
    # the resulting confidence is in [0, 1] regardless of audio loudness.
    auto_a = float(np.dot(a, a))
    auto_b = float(np.dot(b, b))
    denom = (auto_a * auto_b) ** 0.5
    confidence = float(corr[peak_idx]) / denom if denom > 0 else 0.0
    return lag, max(0.0, min(1.0, confidence))


async def compute_incident_audio_sync(
    session: AsyncSession,
    incident_id: str,
    *,
    threshold: float = DEFAULT_PEAK_THRESHOLD,
) -> dict:
    """Compute audio-sync candidates for every pair of videos in an incident.

    Output shape mirrors scene_matches' Group/Pair structure so the
    frontend's SnapBanner workflow can absorb it without a parallel
    schema. Returned as a plain dict to avoid wrapping in a Pydantic
    model only used here; the API layer wraps it.
    """
    started = time.monotonic()
    threshold = max(0.0, min(1.0, float(threshold)))

    rows = await session.execute(
        select(Video.id, Video.fps).where(Video.incident_id == incident_id)
    )
    videos = [(str(vid), float(fps or 30.0)) for vid, fps in rows.all()]

    if len(videos) < 2:
        return {
            "incident_id": incident_id,
            "threshold": threshold,
            "elapsed_ms": int((time.monotonic() - started) * 1000),
            "candidates": [],
            "videos_with_waveform": 0,
        }

    # Load every envelope up front so each is read once. The 100ms
    # waveform for a long video is small (a few hundred KB).
    loaded: dict[str, tuple[np.ndarray, float, float]] = {}
    for vid, fps in videos:
        env = _load_envelope(incident_id, vid)
        if env is None:
            continue
        loaded[vid] = (env[0], env[1], fps)

    candidates: list[AudioSyncCandidate] = []
    ids = sorted(loaded.keys())
    for i in range(len(ids)):
        for j in range(i + 1, len(ids)):
            a_id, b_id = ids[i], ids[j]
            env_a, bucket_a, fps_a = loaded[a_id]
            env_b, bucket_b, _fps_b = loaded[b_id]
            # Both 100ms tiers should have the same bucket_seconds;
            # if not, skip rather than silently misalign.
            if abs(bucket_a - bucket_b) > 1e-6:
                continue
            lag_buckets, conf = _cross_correlate(env_a, env_b)
            if conf < threshold:
                continue
            offset_seconds = lag_buckets * bucket_a
            offset_frames = int(round(offset_seconds * fps_a))
            candidates.append(
                AudioSyncCandidate(
                    video_a_id=a_id,
                    video_b_id=b_id,
                    offset_seconds=round(offset_seconds, 3),
                    offset_frames=offset_frames,
                    confidence=round(conf, 4),
                )
            )

    # Sort highest-confidence first.
    candidates.sort(key=lambda c: -c.confidence)

    return {
        "incident_id": incident_id,
        "threshold": threshold,
        "elapsed_ms": int((time.monotonic() - started) * 1000),
        "videos_with_waveform": len(loaded),
        # ``slots=True`` dataclasses don't have ``__dict__``; serialize
        # by hand. Cheap and explicit.
        "candidates": [
            {
                "video_a_id": c.video_a_id,
                "video_b_id": c.video_b_id,
                "offset_seconds": c.offset_seconds,
                "offset_frames": c.offset_frames,
                "confidence": c.confidence,
            }
            for c in candidates
        ],
    }


__all__ = [
    "DEFAULT_PEAK_THRESHOLD",
    "AudioSyncCandidate",
    "compute_incident_audio_sync",
]
