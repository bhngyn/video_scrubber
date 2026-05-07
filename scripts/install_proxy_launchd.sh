#!/usr/bin/env bash
# Install the host-side proxy worker as a launchd LaunchAgent so it starts at
# login and restarts on crash. Idempotent — safe to re-run after the script
# changes.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_ROOT="${DATA_ROOT:-$REPO_ROOT/data}"
PLIST_NAME="com.video-explorer.proxy-worker.plist"
TEMPLATE="$REPO_ROOT/scripts/$PLIST_NAME.template"
DEST_DIR="$HOME/Library/LaunchAgents"
DEST="$DEST_DIR/$PLIST_NAME"

# Where the launchd-spawned interpreter actually reads the script from.
# macOS TCC denies launchd-spawned binaries access to ~/Documents/, ~/Desktop/,
# ~/Downloads/, ~/Movies/, ~/Music/, ~/Pictures/, and the iCloud Drive — so
# pointing the plist at a script inside the repo (when the repo lives in
# ~/Documents/) gives "Operation not permitted" on every launch and the
# worker never starts. We sidestep that by copying the stdlib-only script
# into ~/.video-explorer/scripts/ (a hidden dotdir, not TCC-protected) and
# pointing the plist there. Re-runs of this installer overwrite the copy so
# the worker stays in lockstep with the source.
SCRIPT_INSTALL_DIR="$HOME/.video-explorer/scripts"
SCRIPT_PATH="$SCRIPT_INSTALL_DIR/proxy_worker_host.py"

if [[ ! -f "$TEMPLATE" ]]; then
  echo "Template not found: $TEMPLATE" >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null; then
  echo "ffmpeg not on PATH. Install first: brew install ffmpeg" >&2
  exit 1
fi

mkdir -p "$DEST_DIR"
mkdir -p "$DATA_ROOT/logs"
mkdir -p "$SCRIPT_INSTALL_DIR"

# Refresh the script copy at the TCC-safe location (see comment above).
cp "$REPO_ROOT/scripts/proxy_worker_host.py" "$SCRIPT_PATH"
chmod +x "$SCRIPT_PATH"

# Unload the previous version (if any) before overwriting the plist. Also
# clean up the legacy `com.sasha.proxy-worker` label so the rename doesn't
# leave two daemons racing.
LEGACY_DEST="$HOME/Library/LaunchAgents/com.sasha.proxy-worker.plist"
if [[ -f "$LEGACY_DEST" ]]; then
  echo "Removing legacy launchd job (com.sasha.proxy-worker)..."
  launchctl unload "$LEGACY_DEST" 2>/dev/null || true
  rm -f "$LEGACY_DEST"
fi
if launchctl list | grep -q "com.video-explorer.proxy-worker"; then
  echo "Unloading existing launchd job..."
  launchctl unload "$DEST" 2>/dev/null || true
fi

# | as sed delimiter since paths contain /.
sed -e "s|{{SCRIPT_PATH}}|$SCRIPT_PATH|g" \
    -e "s|{{REPO_ROOT}}|$REPO_ROOT|g" \
    -e "s|{{DATA_ROOT}}|$DATA_ROOT|g" \
    "$TEMPLATE" > "$DEST"

launchctl load "$DEST"

cat <<EOF

Installed: $DEST
Worker is now running in the background (and at every login).

Logs:
  $DATA_ROOT/logs/proxy-worker-host.out.log
  $DATA_ROOT/logs/proxy-worker-host.err.log

Inspect:
  launchctl list | grep com.video-explorer.proxy-worker
  tail -f "$DATA_ROOT/logs/proxy-worker-host.out.log"

Reminder: set PROXY_MAX_CONCURRENCY=0 in .env and restart the worker
container so it doesn't race this process for proxy jobs.

Remove with: make uninstall-proxy-launchd
EOF
