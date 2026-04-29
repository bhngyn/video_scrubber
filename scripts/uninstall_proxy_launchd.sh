#!/usr/bin/env bash
set -euo pipefail

DEST="$HOME/Library/LaunchAgents/com.sasha.proxy-worker.plist"

if [[ -f "$DEST" ]]; then
  launchctl unload "$DEST" 2>/dev/null || true
  rm "$DEST"
  echo "Removed $DEST"
else
  echo "Not installed: $DEST"
fi

cat <<EOF

The host-side proxy worker is no longer running automatically. To restore
in-container proxy generation, remove or unset PROXY_MAX_CONCURRENCY in .env
and restart the worker container:
  docker compose restart worker
EOF
