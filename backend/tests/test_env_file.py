"""Unit tests for app.api._env_file — the helper used by the proxy-data-root
diag endpoint to atomically rewrite a single key in the host's `.env` file.

The contract:
- preserves comments, blank lines, and unrelated keys
- replaces an existing uncommented `KEY=...` line in place
- appends `KEY=value` if the key is missing
- atomic via tmp + os.replace
- quotes values with shell-meaningful characters
"""
from __future__ import annotations

from pathlib import Path

import pytest

from app.api._env_file import read_key, write_key


def test_read_key_missing_file(tmp_path: Path) -> None:
    assert read_key(tmp_path / "nope.env", "FOO") is None


def test_read_key_present(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text("FOO=bar\nBAZ=qux\n")
    assert read_key(p, "FOO") == "bar"
    assert read_key(p, "BAZ") == "qux"


def test_read_key_empty_value(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text("FOO=\n")
    assert read_key(p, "FOO") == ""


def test_read_key_quoted(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text('PROXY_DATA_ROOT="/Volumes/My Drive/proxies"\n')
    assert read_key(p, "PROXY_DATA_ROOT") == "/Volumes/My Drive/proxies"


def test_read_key_skips_commented(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text("# FOO=should-not-be-read\nBAR=ok\n")
    assert read_key(p, "FOO") is None
    assert read_key(p, "BAR") == "ok"


def test_read_key_strips_inline_comment(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text("FOO=bar  # inline\n")
    assert read_key(p, "FOO") == "bar"


def test_write_key_creates_file(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    write_key(p, "PROXY_DATA_ROOT", "/Volumes/Evidence/proxies")
    assert p.read_text() == "PROXY_DATA_ROOT=/Volumes/Evidence/proxies\n"


def test_write_key_replaces_existing_line_in_place(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text(
        "# header comment\n"
        "FOO=before\n"
        "PROXY_DATA_ROOT=/old\n"
        "BAR=keep\n"
    )
    write_key(p, "PROXY_DATA_ROOT", "/new")
    assert p.read_text() == (
        "# header comment\n"
        "FOO=before\n"
        "PROXY_DATA_ROOT=/new\n"
        "BAR=keep\n"
    )


def test_write_key_appends_when_missing(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text("FOO=bar\nBAZ=qux\n")
    write_key(p, "PROXY_DATA_ROOT", "/Volumes/X")
    assert p.read_text() == "FOO=bar\nBAZ=qux\nPROXY_DATA_ROOT=/Volumes/X\n"


def test_write_key_appends_with_trailing_newline_added(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    # Existing file lacks a final newline.
    p.write_text("FOO=bar")
    write_key(p, "PROXY_DATA_ROOT", "/Volumes/X")
    assert p.read_text() == "FOO=bar\nPROXY_DATA_ROOT=/Volumes/X\n"


def test_write_key_quotes_values_with_spaces(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    write_key(p, "PROXY_DATA_ROOT", "/Volumes/My Drive/proxies")
    written = p.read_text()
    assert written == 'PROXY_DATA_ROOT="/Volumes/My Drive/proxies"\n'
    # Round-trip must reconstruct the exact value.
    assert read_key(p, "PROXY_DATA_ROOT") == "/Volumes/My Drive/proxies"


def test_write_key_quotes_empty_value(tmp_path: Path) -> None:
    p = tmp_path / ".env"
    p.write_text("PROXY_DATA_ROOT=/old\n")
    write_key(p, "PROXY_DATA_ROOT", "")
    assert p.read_text() == 'PROXY_DATA_ROOT=""\n'
    assert read_key(p, "PROXY_DATA_ROOT") == ""


def test_write_key_does_not_touch_commented_line(tmp_path: Path) -> None:
    """A commented-out KEY=... line should not be edited; the new value is
    appended below. This matches how `.env.example` in this repo prefaces
    PROXY_DATA_ROOT with a `#` comment for users to uncomment."""
    p = tmp_path / ".env"
    p.write_text("# PROXY_DATA_ROOT=/old\nFOO=bar\n")
    write_key(p, "PROXY_DATA_ROOT", "/new")
    text = p.read_text()
    assert "# PROXY_DATA_ROOT=/old" in text  # commented line untouched
    assert "PROXY_DATA_ROOT=/new" in text  # new value appended
    # Order: comment kept above, append at the end.
    assert text.endswith("PROXY_DATA_ROOT=/new\n")


def test_write_key_atomic_no_partial_file(tmp_path: Path) -> None:
    """No `.env.tmp` should remain on disk after a successful write."""
    p = tmp_path / ".env"
    p.write_text("FOO=bar\n")
    write_key(p, "PROXY_DATA_ROOT", "/Volumes/X")
    assert not (tmp_path / ".env.tmp").exists()


def test_write_key_preserves_unrelated_quoting(tmp_path: Path) -> None:
    """Other lines — including their quoting style — must round-trip
    unchanged. The user might have hand-quoted other values; we don't get
    to renormalize."""
    p = tmp_path / ".env"
    p.write_text(
        'TEST_VIDEOS_DIR="/Users/brian/Documents/sasha/test videos"\n'
        "INVESTIGATOR_NAME=Investigator\n"
        "PROXY_DATA_ROOT=/old\n"
    )
    write_key(p, "PROXY_DATA_ROOT", "/new")
    assert p.read_text() == (
        'TEST_VIDEOS_DIR="/Users/brian/Documents/sasha/test videos"\n'
        "INVESTIGATOR_NAME=Investigator\n"
        "PROXY_DATA_ROOT=/new\n"
    )


@pytest.mark.parametrize(
    "value",
    [
        "/Volumes/Plain",
        "/Volumes/With Spaces/proxies",
        "/Volumes/With'Quote/proxies",
        '/Volumes/With"DoubleQuote/proxies',
        "/Volumes/With$Dollar/proxies",
        "/Volumes/With#Hash/proxies",
        "/Volumes/With\\Backslash/proxies",
    ],
)
def test_round_trip_special_characters(tmp_path: Path, value: str) -> None:
    p = tmp_path / ".env"
    write_key(p, "PROXY_DATA_ROOT", value)
    assert read_key(p, "PROXY_DATA_ROOT") == value
