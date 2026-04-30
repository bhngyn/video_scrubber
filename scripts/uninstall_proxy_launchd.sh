#!/usr/bin/env bash
set -euo pipefail

NEW_DEST="$HOME/Library/LaunchAgents/com.video-explorer.proxy-worker.plist"
LEGACY_DEST="$HOME/Library/LaunchAgents/com.sasha.proxy-worker.plist"

removed=0
for DEST in "$NEW_DEST" "$LEGACY_DEST"; do
  if [[ -f "$DEST" ]]; then
    launchctl unload "$DEST" 2>/dev/null || true
    rm "$DEST"
    echo "Removed $DEST"
    removed=1
  fi
done

if [[ $removed -eq 0 ]]; then
  echo "Not installed: $NEW_DEST"
fi

cat <<EOF

The host-side proxy worker is no longer running automatically. To restore
in-container proxy generation, remove or unset PROXY_MAX_CONCURRENCY in .env
and restart the worker container:
  docker compose restart worker
EOF
