#!/usr/bin/env bash
# Render the Project Brief HTML to docs/project-brief.pdf via WeasyPrint.
# Idempotent — safe to re-run; ensures WeasyPrint is on PATH.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/index.html"
OUT="$HERE/../project-brief.pdf"

if ! command -v weasyprint >/dev/null 2>&1; then
    if ! command -v pipx >/dev/null 2>&1; then
        echo "error: pipx not found. Install with: brew install pipx && pipx ensurepath" >&2
        exit 1
    fi
    echo ">> installing weasyprint via pipx"
    pipx install weasyprint
fi

echo ">> rendering: $SRC -> $OUT"
weasyprint "$SRC" "$OUT"

SIZE=$(du -h "$OUT" | awk '{print $1}')
if command -v pdfinfo >/dev/null 2>&1; then
    PAGES=$(pdfinfo "$OUT" | awk '/^Pages:/ {print $2}')
else
    PAGES="?"
fi
echo ">> done: $OUT  ($SIZE, $PAGES pages)"
