"""Vectorised pHash math primitives shared across pHash-driven services.

Used by:

- :mod:`reverse_phash` — single-query top-K Hamming search across the library.
- :mod:`repeated_segments` — within-/cross-video repeat detection inside
  one incident.

Both routes do the same shape of work: turn a list of ``VideoPhash`` rows
into a ``uint64`` NumPy array, then compute Hamming distances via XOR +
popcount. Keeping the SWAR popcount in one place means future tweaks (e.g.
swapping in NumPy 2's native ``np.bitwise_count``) only happen once.
"""
from __future__ import annotations

import numpy as np


def popcount64(arr: np.ndarray) -> np.ndarray:
    """Vectorised 64-bit popcount on a uint64 array.

    Uses the SWAR trick (popcount(2-bit), then 4-bit, then 8-bit, etc.) so we
    don't need ``np.unpackbits`` (which would 8x the memory). Returns an
    ``int32`` array of the same shape as ``arr``.
    """
    a = arr.astype(np.uint64, copy=True)
    m1 = np.uint64(0x5555555555555555)
    m2 = np.uint64(0x3333333333333333)
    m4 = np.uint64(0x0F0F0F0F0F0F0F0F)
    h01 = np.uint64(0x0101010101010101)
    a = a - ((a >> np.uint64(1)) & m1)
    a = (a & m2) + ((a >> np.uint64(2)) & m2)
    a = (a + (a >> np.uint64(4))) & m4
    return ((a * h01) >> np.uint64(56)).astype(np.int32)


__all__ = ["popcount64"]
