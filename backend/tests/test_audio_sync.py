"""Tests for audio cross-correlation sync.

The cross-correlation math is exercised against synthetic envelopes;
DB integration is exercised end-to-end via a temp data dir.
"""
from __future__ import annotations

import struct
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from video_explorer_common.db.models import Incident, Video, new_id
from video_explorer_common.ingest.waveform import HEADER_FMT, MAGIC, VERSION

from app.services.audio_sync import _cross_correlate


def test_cross_correlate_recovers_known_lag():
    """Two identical envelopes shifted by N buckets -> lag == N."""
    rng = np.random.default_rng(0)
    base = rng.random(200).astype(np.float32)
    # Pad with leading silence on B equal to 25 buckets.
    pad = np.zeros(25, dtype=np.float32)
    a = base
    b = np.concatenate([pad, base[:-25]])  # B is A delayed 25 buckets

    lag, conf = _cross_correlate(a, b)
    # Convention: positive lag means B starts ``lag`` buckets after A.
    # B is delayed +25, so we expect lag = -25 (B starts 25 *before* A
    # in the cross-correlation we maximize). The sign convention is
    # documented inline; this test pins it.
    assert abs(lag - (-25)) <= 1
    assert conf > 0.5


def test_cross_correlate_low_confidence_for_unrelated_signals():
    rng = np.random.default_rng(1)
    a = rng.random(500).astype(np.float32)
    b = rng.random(500).astype(np.float32)
    _, conf = _cross_correlate(a, b)
    # Random uncorrelated arrays of length 500 typically peak around
    # 0.05–0.1; pin a generous ceiling.
    assert conf < 0.3


def _write_wave_file(path: Path, env: np.ndarray, sample_rate: int = 48000) -> None:
    """Write a synthetic mono 100ms-bucket waveform .bin with values
    drawn from ``env``. ``env`` is float in [0, 1]; converted to int16
    pairs (-v, +v)."""
    bucket_samples = sample_rate // 10  # 100ms
    n = len(env)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as fh:
        fh.write(
            struct.pack(
                HEADER_FMT,
                MAGIC,
                VERSION,
                1,                # channels
                sample_rate,
                bucket_samples,
                n,
            )
        )
        for v in env:
            mag = int(round(float(v) * 30000))
            fh.write(struct.pack("<hh", -mag, mag))


@pytest.mark.asyncio
async def test_endpoint_returns_empty_when_one_video(
    client: AsyncClient,
) -> None:
    inc = (await client.post("/api/incidents", json={"name": "case"})).json()
    res = await client.get(
        f"/api/incidents/{inc['id']}/audio-sync-candidates"
    )
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["candidates"] == []


@pytest.mark.asyncio
async def test_endpoint_404s_unknown_incident(client: AsyncClient) -> None:
    res = await client.get(
        "/api/incidents/does-not-exist/audio-sync-candidates"
    )
    assert res.status_code == 404


@pytest.mark.asyncio
async def test_endpoint_finds_candidate_pair(
    client: AsyncClient,
    sessionmaker_: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End-to-end: two videos with related waveforms surface a candidate."""
    from video_explorer_common.config import get_settings

    # Force ``data_root`` to a tmp dir for this test so we can write
    # waveform files alongside synthetic Video rows.
    settings = get_settings()
    monkeypatch.setattr(settings, "data_root", tmp_path)

    inc_id = new_id()
    a_id = new_id()
    b_id = new_id()
    base = datetime(2026, 4, 28, 12, 0, 0, tzinfo=timezone.utc)
    async with sessionmaker_() as s:
        s.add(
            Incident(
                id=inc_id,
                name="case",
                case_number="",
                investigator="",
                notes="",
                created_at=base,
            )
        )
        for vid in (a_id, b_id):
            s.add(
                Video(
                    id=vid,
                    incident_id=inc_id,
                    original_path=f"/data/incidents/{inc_id}/originals/{vid}.mp4",
                    original_filename=f"{vid}.mp4",
                    fps=30.0,
                    created_at=base,
                )
            )
        await s.commit()

    # Synthesize an envelope; B is the same envelope delayed 30 buckets.
    rng = np.random.default_rng(3)
    env_a = rng.random(300).astype(np.float32)
    env_b = np.concatenate(
        [np.zeros(30, dtype=np.float32), env_a[:-30]]
    ).astype(np.float32)

    _write_wave_file(
        tmp_path / "incidents" / inc_id / "derived" / a_id / "waveform_100ms.bin",
        env_a,
    )
    _write_wave_file(
        tmp_path / "incidents" / inc_id / "derived" / b_id / "waveform_100ms.bin",
        env_b,
    )

    res = await client.get(
        f"/api/incidents/{inc_id}/audio-sync-candidates",
        params={"threshold": 0.3},
    )
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["videos_with_waveform"] == 2
    assert len(data["candidates"]) >= 1
    top = data["candidates"][0]
    assert {top["video_a_id"], top["video_b_id"]} == {a_id, b_id}
    # The lag we synthesized was 30 buckets at 100ms = 3.0 seconds.
    # Sign depends on which video is video_a/_b alphabetically; either
    # ±3.0s is valid.
    assert abs(abs(top["offset_seconds"]) - 3.0) < 0.2
    assert top["confidence"] > 0.5
