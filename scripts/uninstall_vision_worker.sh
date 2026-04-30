#!/usr/bin/env bash
set -euo pipefail

DEST="$HOME/Library/LaunchAgents/com.video-explorer.vision-worker.plist"
VENV_DIR="$HOME/.video-explorer/vision-venv"

if [[ -f "$DEST" ]]; then
  launchctl unload "$DEST" 2>/dev/null || true
  rm "$DEST"
  echo "Removed $DEST"
else
  echo "Not installed: $DEST"
fi

cat <<EOF

The host-side vision worker is no longer running automatically.

The Python venv at $VENV_DIR is left in place — it's safe to keep around
for a future reinstall without re-downloading torch + the model weights.
Remove it manually with:
  rm -rf "$VENV_DIR"

To run vision in-container instead (CPU fallback, much slower), set
VISION_MAX_CONCURRENCY=1 in .env and recreate the worker container:
  docker compose up -d worker
EOF
