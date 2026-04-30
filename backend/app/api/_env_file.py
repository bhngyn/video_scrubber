"""Tiny stdlib-only helper for atomic edits of a single key in a `.env` file.

Used by the proxy-data-root settings endpoint so the user can change
``PROXY_DATA_ROOT`` from the UI without opening a terminal. The bind-mount
makes the host's ``.env`` available at ``/app/.env`` inside the backend
container; this module reads, mutates, and atomically writes it.

Scope on purpose: read one key, write one key. We don't aspire to be
python-dotenv. Rules:

- preserve comments, blank lines, and unrelated keys verbatim
- replace an existing ``KEY=...`` line in place if present
- otherwise append ``KEY=value`` at the end
- atomic: write to ``<file>.tmp`` then ``os.replace`` so a crash mid-write
  can't leave a half-written ``.env``
- quote the value if it contains shell-meaningful characters; otherwise
  leave bare so the diff is minimal for users who'll eyeball the file
"""
from __future__ import annotations

import os
import re
from pathlib import Path

_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=")
_NEEDS_QUOTING = re.compile(r"[\s\"'#$`\\]")


def _quote(value: str) -> str:
    """Return a shell-safe `.env` value. No quoting if the value is plain."""
    if value == "":
        return '""'
    if _NEEDS_QUOTING.search(value):
        # Double-quote and escape embedded double-quotes + backslashes.
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


def _strip_quotes(value: str) -> str:
    """Inverse of _quote for reads. Trims trailing inline comments."""
    s = value.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        inner = s[1:-1]
        if s[0] == '"':
            inner = inner.replace('\\"', '"').replace("\\\\", "\\")
        return inner
    # Bare value: drop trailing inline `# comment`.
    hash_idx = s.find("#")
    if hash_idx >= 0:
        s = s[:hash_idx].rstrip()
    return s


def read_key(path: Path, key: str) -> str | None:
    """Return the value for ``key`` in the env file at ``path``.

    Returns None if the file doesn't exist, the key isn't present, or the
    line is commented out. An empty value (``KEY=``) returns ``""``.
    """
    if not path.exists():
        return None
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    for line in text.splitlines():
        stripped = line.lstrip()
        if not stripped or stripped.startswith("#"):
            continue
        m = _KEY_RE.match(stripped)
        if m and m.group(1) == key:
            value = stripped[m.end():]
            return _strip_quotes(value)
    return None


def write_key(path: Path, key: str, value: str) -> None:
    """Atomically set ``key=value`` in the env file at ``path``.

    If ``path`` doesn't exist it's created. If the key already appears
    (uncommented) its line is rewritten in place; otherwise the new
    assignment is appended. Comments and other keys are preserved.

    Atomic via tmp-file + ``os.replace`` so a partial write can't corrupt
    the file. The file's text encoding is assumed UTF-8.
    """
    quoted = _quote(value)
    new_line = f"{key}={quoted}"

    if path.exists():
        original = path.read_text(encoding="utf-8")
    else:
        original = ""

    lines = original.splitlines(keepends=True)
    found = False
    out: list[str] = []
    for line in lines:
        stripped = line.lstrip()
        m = _KEY_RE.match(stripped)
        if m and m.group(1) == key and not stripped.startswith("#"):
            # Preserve the trailing newline shape from the original line.
            newline = "\n" if line.endswith("\n") else ""
            out.append(new_line + newline)
            found = True
        else:
            out.append(line)

    if not found:
        # Append. Make sure the existing file ends with a newline before us.
        if out and not out[-1].endswith("\n"):
            out[-1] = out[-1] + "\n"
        out.append(new_line + "\n")

    new_text = "".join(out)

    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(new_text, encoding="utf-8")
    os.replace(tmp, path)
