"""One-shot migration of in-place proxies to an external proxy root.

When PROXY_DATA_ROOT is set, the worker moves any proxy.mp4 under
data_root/incidents/*/derived/*/ to <PROXY_DATA_ROOT>/incidents/*/derived/*/.
The migration must be idempotent across restarts and never crash the worker.
"""
from __future__ import annotations

import shutil
from collections.abc import Iterator
from pathlib import Path

import pytest

from video_explorer_common.config import get_settings


@pytest.fixture
def roots(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[Path, Path]]:
    data = tmp_path / "data"
    proxy = tmp_path / "external"
    data.mkdir()
    proxy.mkdir()
    monkeypatch.setenv("DATA_ROOT", str(data))
    monkeypatch.setenv("DB_PATH", str(data / "incidents.db"))
    monkeypatch.setenv("PROXY_DATA_ROOT", str(proxy))
    get_settings.cache_clear()
    yield data, proxy
    get_settings.cache_clear()


def _make_legacy_proxy(data: Path, incident_id: str, video_id: str, content: bytes) -> Path:
    derived = data / "incidents" / incident_id / "derived" / video_id
    derived.mkdir(parents=True)
    p = derived / "proxy.mp4"
    p.write_bytes(content)
    return p


def test_migrate_moves_legacy_proxy(roots: tuple[Path, Path]) -> None:
    from app.runner import _migrate_existing_proxies

    data, proxy = roots
    src = _make_legacy_proxy(data, "inc1", "vid1", b"video-bytes")

    _migrate_existing_proxies()

    target = proxy / "incidents" / "inc1" / "derived" / "vid1" / "proxy.mp4"
    assert target.exists()
    assert target.read_bytes() == b"video-bytes"
    assert not src.exists()
    # Sibling derived assets (none here, but the parent dir must remain so
    # callers can drop other files into it).
    assert src.parent.exists()


def test_migrate_idempotent(roots: tuple[Path, Path]) -> None:
    from app.runner import _migrate_existing_proxies

    data, proxy = roots
    target = proxy / "incidents" / "inc1" / "derived" / "vid1" / "proxy.mp4"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"already-migrated")
    # A stale source exists too — older partial migration left it behind.
    src = _make_legacy_proxy(data, "inc1", "vid1", b"different-bytes")

    _migrate_existing_proxies()

    # Target must not be overwritten; source left in place since we don't know
    # which to trust.
    assert target.read_bytes() == b"already-migrated"
    assert src.exists()


def test_migrate_no_op_when_unset(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.runner import _migrate_existing_proxies

    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("DATA_ROOT", str(data))
    monkeypatch.setenv("DB_PATH", str(data / "incidents.db"))
    monkeypatch.delenv("PROXY_DATA_ROOT", raising=False)
    get_settings.cache_clear()
    try:
        src = _make_legacy_proxy(data, "inc1", "vid1", b"x")
        _migrate_existing_proxies()
        # Default mode: nothing to migrate, source untouched.
        assert src.exists()
    finally:
        get_settings.cache_clear()


def test_migrate_survives_copy_failure(
    roots: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from app import runner
    from app.runner import _migrate_existing_proxies

    data, proxy = roots
    src = _make_legacy_proxy(data, "inc1", "vid1", b"video-bytes")

    def _boom(*_args: object, **_kwargs: object) -> None:
        raise OSError("disk pulled")

    monkeypatch.setattr(runner.shutil, "copy2", _boom)

    # Must not raise.
    _migrate_existing_proxies()

    # Source is preserved on failure; target absent.
    assert src.exists()
    target = proxy / "incidents" / "inc1" / "derived" / "vid1" / "proxy.mp4"
    assert not target.exists()


def test_migrate_skips_when_target_equals_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pathological case: PROXY_DATA_ROOT points back at DATA_ROOT.

    The function bails before touching disk; no copy, no remove.
    """
    from app.runner import _migrate_existing_proxies

    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("DATA_ROOT", str(data))
    monkeypatch.setenv("DB_PATH", str(data / "incidents.db"))
    monkeypatch.setenv("PROXY_DATA_ROOT", str(data))
    get_settings.cache_clear()
    try:
        src = _make_legacy_proxy(data, "inc1", "vid1", b"x")
        _migrate_existing_proxies()
        assert src.exists()
    finally:
        get_settings.cache_clear()
