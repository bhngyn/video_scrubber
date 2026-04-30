"""Storage helpers: proxy path resolution and public_url_for under both modes.

Default mode keeps proxies under ``data_root``; external mode (PROXY_DATA_ROOT
set) places them under a separate root and serves them at ``/proxy-data/...``.
The two modes share the same on-disk shape so callers don't branch.
"""
from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from video_explorer_common.config import get_settings


@pytest.fixture
def settings_with_roots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[Path, Path]]:
    data = tmp_path / "data"
    proxy = tmp_path / "external-proxies"
    data.mkdir()
    proxy.mkdir()
    monkeypatch.setenv("DATA_ROOT", str(data))
    monkeypatch.setenv("DB_PATH", str(data / "incidents.db"))
    monkeypatch.setenv("PROXY_DATA_ROOT", str(proxy))
    get_settings.cache_clear()
    yield data, proxy
    get_settings.cache_clear()


@pytest.fixture
def settings_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("DATA_ROOT", str(data))
    monkeypatch.setenv("DB_PATH", str(data / "incidents.db"))
    monkeypatch.delenv("PROXY_DATA_ROOT", raising=False)
    get_settings.cache_clear()
    yield data
    get_settings.cache_clear()


def test_proxy_path_default_mode(settings_default: Path) -> None:
    from video_explorer_common.storage import derived_dir, proxy_path

    p = proxy_path("inc1", "vid1")
    assert p == derived_dir("inc1", "vid1") / "proxy.mp4"
    assert str(p).startswith(str(settings_default))


def test_proxy_path_external_mode(settings_with_roots: tuple[Path, Path]) -> None:
    from video_explorer_common.storage import derived_dir, proxy_path

    data, proxy = settings_with_roots
    p = proxy_path("inc1", "vid1")
    assert p == proxy / "incidents" / "inc1" / "derived" / "vid1" / "proxy.mp4"
    # And critically: not under the regular data root.
    derived = derived_dir("inc1", "vid1")
    assert str(derived).startswith(str(data))
    assert not str(p).startswith(str(data))


def test_public_url_for_default_mode(settings_default: Path) -> None:
    from video_explorer_common.storage import (
        ensure_derived_layout,
        proxy_path,
        public_url_for,
    )

    ensure_derived_layout("inc1", "vid1")
    p = proxy_path("inc1", "vid1")
    p.touch()
    assert public_url_for(p) == "/data/incidents/inc1/derived/vid1/proxy.mp4"


def test_public_url_for_external_mode(settings_with_roots: tuple[Path, Path]) -> None:
    from video_explorer_common.storage import (
        ensure_proxy_layout,
        proxy_path,
        public_url_for,
    )

    ensure_proxy_layout("inc1", "vid1")
    p = proxy_path("inc1", "vid1")
    p.touch()
    assert public_url_for(p) == "/proxy-data/incidents/inc1/derived/vid1/proxy.mp4"


def test_public_url_for_originals_returns_none(settings_default: Path) -> None:
    from video_explorer_common.storage import ensure_incident_layout, originals_dir, public_url_for

    ensure_incident_layout("inc1")
    fake = originals_dir("inc1") / "evidence.mp4"
    fake.touch()
    assert public_url_for(fake) is None


def test_public_url_for_originals_blocked_in_external_mode(
    settings_with_roots: tuple[Path, Path],
) -> None:
    from video_explorer_common.storage import ensure_incident_layout, originals_dir, public_url_for

    ensure_incident_layout("inc1")
    fake = originals_dir("inc1") / "evidence.mp4"
    fake.touch()
    # Even when proxy_data_root is set, originals live under data_root and
    # must still get the None treatment from the data_root branch.
    assert public_url_for(fake) is None


def test_public_url_for_unrelated_path(settings_with_roots: tuple[Path, Path]) -> None:
    from video_explorer_common.storage import public_url_for

    assert public_url_for(Path("/etc/hosts")) is None


def test_proxy_dir_separate_from_derived_dir(
    settings_with_roots: tuple[Path, Path],
) -> None:
    from video_explorer_common.storage import derived_dir, proxy_dir

    data, proxy = settings_with_roots
    d = derived_dir("inc1", "vid1")
    p = proxy_dir("inc1", "vid1")
    assert d != p
    assert str(d).startswith(str(data))
    assert str(p).startswith(str(proxy))
    # Same trailing structure so the on-disk shape is recognisable.
    assert d.parts[-3:] == p.parts[-3:] == ("inc1", "derived", "vid1")
