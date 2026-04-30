"""Video Explorer waveform peaks — binary format spec + helpers.

Format (little-endian, version 1, 18-byte header):

    magic           4 bytes   b"SWAV"
    version         u8        1
    channels        u8        1 (we downmix to mono at ingest)
    sample_rate     u32       e.g. 48000
    bucket_samples  u32       samples per bucket (480 for 10ms @ 48k, etc.)
    num_buckets     u32
    [then num_buckets * channels pairs of (min:i16, max:i16)]

For MVP the waveform is always mono — investigators read amplitude, not
stereo separation. The header still records channels so future stereo support
doesn't require a format bump.

Frontend parser must match exactly. Vitest fixture round-trip test against a
Python-generated sample is the canonical guard against drift.
"""
from __future__ import annotations

import struct
from pathlib import Path
from typing import BinaryIO, Iterable

MAGIC = b"SWAV"
VERSION = 1
HEADER_FMT = "<4sBBIII"
HEADER_LEN = struct.calcsize(HEADER_FMT)
PAIR_FMT = "<hh"
PAIR_LEN = struct.calcsize(PAIR_FMT)


def write_header(
    fh: BinaryIO,
    *,
    channels: int,
    sample_rate: int,
    bucket_samples: int,
    num_buckets: int,
) -> None:
    fh.write(
        struct.pack(
            HEADER_FMT,
            MAGIC,
            VERSION,
            channels,
            sample_rate,
            bucket_samples,
            num_buckets,
        )
    )


def write_pair(fh: BinaryIO, low: int, high: int) -> None:
    fh.write(struct.pack(PAIR_FMT, max(-32768, low), min(32767, high)))


def parse_header(data: bytes) -> dict:
    """Pure-Python parser used by tests and by the diag tools."""
    magic, version, channels, sr, bucket, nbuckets = struct.unpack_from(
        HEADER_FMT, data, 0
    )
    if magic != MAGIC:
        raise ValueError(f"bad magic: {magic!r}")
    if version != VERSION:
        raise ValueError(f"bad version: {version}")
    return {
        "magic": magic,
        "version": version,
        "channels": channels,
        "sample_rate": sr,
        "bucket_samples": bucket,
        "num_buckets": nbuckets,
    }


def reduce_pcm_to_buckets(
    samples: Iterable[int], bucket_samples: int
) -> Iterable[tuple[int, int]]:
    """Yield (min, max) pairs over fixed-size buckets of int16 samples.

    The final partial bucket (if any) is yielded with its own min/max — the
    caller decides whether to keep or discard it. We keep it; it's at most
    one bucket short of a full one.
    """
    lo = 32767
    hi = -32768
    n = 0
    for s in samples:
        if s < lo:
            lo = s
        if s > hi:
            hi = s
        n += 1
        if n >= bucket_samples:
            yield lo, hi
            lo = 32767
            hi = -32768
            n = 0
    if n > 0:
        yield lo, hi


def estimate_num_buckets(total_samples: int, bucket_samples: int) -> int:
    return (total_samples + bucket_samples - 1) // bucket_samples
