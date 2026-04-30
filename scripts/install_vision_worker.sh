#!/usr/bin/env bash
# Install the host-side vision worker as a launchd LaunchAgent so it
# starts at login and restarts on crash. Idempotent — safe to re-run
# after the script changes.
#
# Sets up a per-user venv at ~/.video-explorer/vision-venv with torch
# (MPS-capable on Apple Silicon), ultralytics, Pillow, and numpy. The
# venv is a one-time install (~2 GB on disk); subsequent runs of this
# script reuse it.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_ROOT="${DATA_ROOT:-$REPO_ROOT/data}"
VISION_DEVICE="${VISION_DEVICE:-mps}"
PLIST_NAME="com.video-explorer.vision-worker.plist"
TEMPLATE="$REPO_ROOT/scripts/$PLIST_NAME.template"
DEST_DIR="$HOME/Library/LaunchAgents"
DEST="$DEST_DIR/$PLIST_NAME"

VENV_HOME="$HOME/.video-explorer"
VENV_DIR="$VENV_HOME/vision-venv"
VENV_PYTHON="$VENV_DIR/bin/python"

if [[ ! -f "$TEMPLATE" ]]; then
  echo "Template not found: $TEMPLATE" >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null; then
  echo "ffmpeg not on PATH. Install first: brew install ffmpeg" >&2
  exit 1
fi

# Pick a host Python ≥ 3.11. Prefer python3.12 if available; fall back
# to whichever python3 is on PATH.
HOST_PYTHON=""
for cand in python3.12 python3.11 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    HOST_PYTHON="$cand"
    break
  fi
done
if [[ -z "$HOST_PYTHON" ]]; then
  echo "No usable python3 found on PATH. Install Python 3.11+ first." >&2
  exit 1
fi

mkdir -p "$VENV_HOME" "$DEST_DIR" "$DATA_ROOT/logs"

if [[ ! -x "$VENV_PYTHON" ]]; then
  echo "[install-vision] creating venv at $VENV_DIR using $($HOST_PYTHON --version)..."
  "$HOST_PYTHON" -m venv "$VENV_DIR"
fi

echo "[install-vision] upgrading pip + installing ML deps (this may take a few minutes)..."
"$VENV_PYTHON" -m pip install --upgrade pip wheel >/dev/null
# torch is the heaviest piece; explicit nightly/MPS-capable wheels are
# the default on macOS arm64. Pin majors loosely — minor versions are
# binary-compat across DINOv2 / ultralytics for what we use here.
"$VENV_PYTHON" -m pip install \
  "torch>=2.1" \
  "torchvision>=0.16" \
  "ultralytics>=8.0" \
  "Pillow>=10.0" \
  "numpy>=1.26"

# Pre-warm caches so the first job doesn't pay the network round-trip.
echo "[install-vision] pre-downloading model weights..."
"$VENV_PYTHON" - <<'PY'
import os, sys
# DINOv2 via torch.hub
import torch
print("torch", torch.__version__, "device-supports-mps:", torch.backends.mps.is_available())
torch.hub.load("facebookresearch/dinov2", os.environ.get("VISION_ENCODER", "dinov2_vits14"), trust_repo=True, verbose=False)
# YOLO via ultralytics — instantiating downloads weights to ~/.config/Ultralytics
from ultralytics import YOLO
YOLO(os.environ.get("VISION_DETECTOR", "yolov8n") + ".pt")
print("[install-vision] models cached.")
PY

# Unload any previous version before overwriting the plist.
if launchctl list | grep -q "com.video-explorer.vision-worker"; then
  echo "[install-vision] unloading existing launchd job..."
  launchctl unload "$DEST" 2>/dev/null || true
fi

# | as sed delimiter since paths contain /.
sed -e "s|{{REPO_ROOT}}|$REPO_ROOT|g" \
    -e "s|{{DATA_ROOT}}|$DATA_ROOT|g" \
    -e "s|{{VENV_PYTHON}}|$VENV_PYTHON|g" \
    -e "s|{{VISION_DEVICE}}|$VISION_DEVICE|g" \
    "$TEMPLATE" > "$DEST"

chmod +x "$REPO_ROOT/scripts/vision_worker_host.py"
launchctl load "$DEST"

cat <<EOF

Installed: $DEST
Vision worker is running in the background (and at every login).

Logs:
  $DATA_ROOT/logs/vision-worker-host.out.log
  $DATA_ROOT/logs/vision-worker-host.err.log

Inspect:
  launchctl list | grep com.video-explorer.vision-worker
  tail -f "$DATA_ROOT/logs/vision-worker-host.out.log"

Reminder: VISION_MAX_CONCURRENCY defaults to 0 so the in-container
vision pool stays empty and doesn't race this process. Don't change
that unless you also uninstall this worker.

Remove with: make uninstall-vision-worker
EOF
