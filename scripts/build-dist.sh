#!/usr/bin/env bash
# Stages a self-contained Video Explorer distribution for handing to a
# colleague. The tarball is "no-build, no-download": all docker images are
# pre-built locally and saved into the bundle, and the frontend is shipped as
# a pre-built static SPA. The colleague extracts, runs launchers/start-no-acceleration.command (or start-with-acceleration.command), and reaches
# http://localhost:7777 without touching npm, pip, docker build, or the
# internet.
#
# Output: dist/video-explorer/  (staged tree)
#         dist/video-explorer.tar.gz  (tarball ready to ship)
#
# Re-run any time. Existing dist/ is wiped first.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_NAME="video-explorer"
STAGE="$REPO_ROOT/dist/$DIST_NAME"
TARBALL="$REPO_ROOT/dist/$DIST_NAME.tar.gz"

NGINX_BASE="nginx:1.27-alpine"
BACKEND_IMG="sasha-backend:latest"
WORKER_IMG="sasha-worker:latest"

echo "==> Staging $STAGE"
rm -rf "$REPO_ROOT/dist"
mkdir -p "$STAGE"

# ------------------------------------------------------------------
# 1. Source tree (excluding everything that bloats or leaks state)
# ------------------------------------------------------------------
rsync -a \
  --exclude='.git/' \
  --exclude='.github/' \
  --exclude='.claude/' \
  --exclude='.vscode/' \
  --exclude='.idea/' \
  --exclude='node_modules/' \
  --exclude='dist/' \
  --exclude='.venv/' \
  --exclude='venv/' \
  --exclude='__pycache__/' \
  --exclude='*.pyc' \
  --exclude='.pytest_cache/' \
  --exclude='.ruff_cache/' \
  --exclude='.mypy_cache/' \
  --exclude='.vite/' \
  --exclude='*.tsbuildinfo' \
  --exclude='.DS_Store' \
  --exclude='data/' \
  --exclude='input_videos/' \
  --exclude='test videos/' \
  --exclude='test-videos/' \
  --exclude='.env' \
  --exclude='*.tar.gz' \
  --exclude='*.tgz' \
  --exclude='yolov8n.pt' \
  --exclude='*.pt' \
  --exclude='docs/user-guide/build/' \
  --exclude='instructions.txt' \
  --exclude='sasha-handover.tar.gz' \
  --exclude='data/backups/' \
  "$REPO_ROOT/" "$STAGE/"

# ------------------------------------------------------------------
# 2. PDFs (build if missing, copy into stage)
# ------------------------------------------------------------------
if [ ! -f "$REPO_ROOT/docs/user-guide.pdf" ]; then
    echo "==> Building user-guide PDF"
    bash "$REPO_ROOT/docs/user-guide/build.sh" >/dev/null
fi
if [ ! -f "$REPO_ROOT/docs/project-brief.pdf" ]; then
    echo "==> Building project-brief PDF"
    bash "$REPO_ROOT/docs/project-brief/build.sh" >/dev/null
fi
cp "$REPO_ROOT/docs/user-guide.pdf"   "$STAGE/docs/user-guide.pdf"
cp "$REPO_ROOT/docs/project-brief.pdf" "$STAGE/docs/project-brief.pdf"

# ------------------------------------------------------------------
# 3. Build the static frontend bundle
# ------------------------------------------------------------------
echo "==> Building static frontend (vite build)"
(
    cd "$REPO_ROOT/frontend"
    if [ ! -d node_modules ]; then
        # Use the project's frontend container as the build host so we don't
        # depend on Node being on PATH.
        docker compose -f "$REPO_ROOT/docker-compose.yml" run --rm \
            -v "$REPO_ROOT/frontend:/app" \
            -w /app \
            frontend sh -c 'npm ci && npm run build'
    else
        npm run build
    fi
)
mkdir -p "$STAGE/frontend-dist"
cp -R "$REPO_ROOT/frontend/dist/"* "$STAGE/frontend-dist/"

# ------------------------------------------------------------------
# 4. Build backend + worker images and pull nginx base
# ------------------------------------------------------------------
echo "==> Building backend + worker images"
docker compose -f "$REPO_ROOT/docker-compose.yml" build backend worker

echo "==> Pulling $NGINX_BASE (so it lands in the saved bundle)"
docker pull "$NGINX_BASE"

# ------------------------------------------------------------------
# 5. Save all images to a single gzipped archive
# ------------------------------------------------------------------
echo "==> Saving images to docker-images.tar.gz"
docker save "$BACKEND_IMG" "$WORKER_IMG" "$NGINX_BASE" \
    | gzip --fast > "$STAGE/docker-images.tar.gz"

# ------------------------------------------------------------------
# 6. Production docker-compose.yml — image-based, no frontend service
# ------------------------------------------------------------------
echo "==> Writing production docker-compose.yml"
cat > "$STAGE/docker-compose.yml" <<EOF
# Production compose — image:-only, no \`build:\`, no source bind mounts.
# Pre-built images and the static frontend bundle ship in the tarball; the
# colleague runs launchers/start-no-acceleration.command (or start-with-acceleration.command) which docker-loads them before \`docker compose up\`.
services:
  nginx:
    image: $NGINX_BASE
    container_name: video-explorer-nginx
    ports:
      - "127.0.0.1:7777:80"
    volumes:
      - ./nginx/nginx.conf:/etc/nginx/nginx.conf:ro
      - ./frontend-dist:/usr/share/nginx/html:ro
      - ./data:/data:ro
      - "\${PROXY_DATA_ROOT:-./data}:/proxy-data:ro"
    depends_on:
      - backend
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1/api/health"]
      interval: 30s
      timeout: 5s
      start_period: 15s
      retries: 3
    mem_limit: 256m

  backend:
    image: $BACKEND_IMG
    container_name: video-explorer-backend
    environment:
      - DATA_ROOT=/data
      - TEST_VIDEOS_ROOT=/test-videos
      - DB_PATH=/data/incidents.db
      - HOST_DATA_ROOT=\${HOST_DATA_ROOT:-./data}
      - PROXY_DATA_ROOT=/proxy-data
      - INVESTIGATOR_NAME=\${INVESTIGATOR_NAME:-Investigator}
      - ENABLE_DIAGNOSTICS=\${ENABLE_DIAGNOSTICS:-0}
      - DEV_INGEST_FROM_PATH=\${DEV_INGEST_FROM_PATH:-0}
      - LOG_LEVEL=\${LOG_LEVEL:-INFO}
      - CONTAINER_ROLE=backend
      - VISION_HOST_QUERY_URL=\${VISION_HOST_QUERY_URL:-http://host.docker.internal:8765}
    extra_hosts:
      - "host.docker.internal:host-gateway"
    volumes:
      - ./data:/data
      - "\${PROXY_DATA_ROOT:-./data}:/proxy-data"
      - "\${TEST_VIDEOS_DIR:-./input_videos}:/test-videos:ro"
      - ./.env:/app/.env
    working_dir: /app/backend
    command: ["sh", "-c", "alembic upgrade head && uvicorn app.main:app --host 0.0.0.0 --port 8000"]
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:8000/api/health"]
      interval: 30s
      timeout: 5s
      start_period: 30s
      retries: 3
    mem_limit: 2g
    cpus: 2.0

  worker:
    image: $WORKER_IMG
    container_name: video-explorer-worker
    environment:
      - DATA_ROOT=/data
      - TEST_VIDEOS_ROOT=/test-videos
      - DB_PATH=/data/incidents.db
      - PROXY_DATA_ROOT=/proxy-data
      - WORKER_MAX_CONCURRENCY=\${WORKER_MAX_CONCURRENCY:-}
      - PROXY_MAX_CONCURRENCY=\${PROXY_MAX_CONCURRENCY:-}
      - PROXY_X264_PRESET=\${PROXY_X264_PRESET:-veryfast}
      - VISION_MAX_CONCURRENCY=\${VISION_MAX_CONCURRENCY:-}
      - VISION_DEVICE=\${VISION_DEVICE:-cpu}
      - VISION_ENCODER=\${VISION_ENCODER:-dinov2_vits14}
      - VISION_DETECTOR=\${VISION_DETECTOR:-yolov8n}
      - VISION_INPUT_SIZE=\${VISION_INPUT_SIZE:-518}
      - VISION_DET_CONFIDENCE=\${VISION_DET_CONFIDENCE:-0.4}
      - LOG_LEVEL=\${LOG_LEVEL:-INFO}
      - CONTAINER_ROLE=worker
    volumes:
      - ./data:/data
      - ./data/originals:/data/originals:ro
      - "\${PROXY_DATA_ROOT:-./data}:/proxy-data"
      - "\${TEST_VIDEOS_DIR:-./input_videos}:/test-videos:ro"
    working_dir: /app/worker
    command: ["python", "-m", "app.main"]
    depends_on:
      # Wait for backend to be HEALTHY (i.e. alembic has finished and
      # uvicorn is responding on /api/health) before the worker tries to
      # read the DB. Hitting a half-migrated SQLite file via Docker
      # Desktop's VirtioFS reliably corrupts WAL state — the
      # "malformed database schema" error mode.
      backend:
        condition: service_healthy
    restart: unless-stopped
    healthcheck:
      test: ["CMD-SHELL", "test -f /data/logs/worker.log && find /data/logs/worker.log -mmin -2 | grep -q ."]
      interval: 60s
      timeout: 5s
      start_period: 60s
      retries: 3
    mem_limit: 8g
    cpus: 4.0
EOF

# ------------------------------------------------------------------
# 7. Production nginx config — serves the static SPA, no Vite proxy
# ------------------------------------------------------------------
echo "==> Writing production nginx.conf"
cat > "$STAGE/nginx/nginx.conf" <<'EOF'
worker_processes auto;
events { worker_connections 1024; }

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    client_max_body_size 50G;

    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 65;

    proxy_buffer_size 16k;
    proxy_buffers 8 16k;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript;

    upstream backend  { server backend:8000; }

    server {
        listen 80 default_server;
        server_name _;

        # SSE: must disable proxy buffering and chunking; long timeouts.
        location ~ ^/api/.*/jobs/stream$ {
            proxy_pass http://backend;
            proxy_http_version 1.1;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_buffering off;
            proxy_cache off;
            proxy_read_timeout 24h;
            proxy_send_timeout 24h;
            chunked_transfer_encoding on;
            add_header X-Accel-Buffering no;
        }

        # API
        location /api/ {
            proxy_pass http://backend;
            proxy_http_version 1.1;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_read_timeout 1h;
            proxy_send_timeout 1h;
        }

        # Defense-in-depth: never serve originals via HTTP.
        location ~ ^/data/originals/ { return 403; }
        location ~ ^/data/incidents/[^/]+/originals/ { return 403; }
        location ~ ^/proxy-data/incidents/[^/]+/originals/ { return 403; }

        # Derived media (proxies, sprites, waveforms, motion). Range-friendly.
        location /data/ {
            alias /data/;
            add_header Accept-Ranges bytes;
            add_header Cache-Control "public, max-age=3600";
            add_header X-Content-Type-Options nosniff;
            sendfile on;
            tcp_nopush on;
        }

        # Proxy media on the optional external drive.
        location /proxy-data/ {
            alias /proxy-data/;
            add_header Accept-Ranges bytes;
            add_header Cache-Control "public, max-age=3600";
            add_header X-Content-Type-Options nosniff;
            sendfile on;
            tcp_nopush on;
        }

        # Static SPA — try the file, then fall back to index.html for client routes.
        root /usr/share/nginx/html;
        location / {
            try_files $uri $uri/ /index.html;
            add_header Cache-Control "no-cache";
        }

        # Hashed bundle assets — long-cache.
        location /assets/ {
            try_files $uri =404;
            add_header Cache-Control "public, max-age=31536000, immutable";
        }
    }
}
EOF

# ------------------------------------------------------------------
# 8. Placeholder dirs and .env (locked-down)
# ------------------------------------------------------------------
mkdir -p "$STAGE/data" "$STAGE/data/originals" "$STAGE/input_videos"
touch "$STAGE/data/.gitkeep" "$STAGE/data/originals/.gitkeep" "$STAGE/input_videos/.gitkeep"

cat > "$STAGE/.env" <<'EOF'
# Video Explorer — out-of-the-box defaults. Edit anything below if you want
# to point at a different videos directory or stash the SQLite DB elsewhere.

# Where this stack reaches the running app: http://localhost:7777

# Source videos. Drop your .mp4s into ./input_videos/ or change this to point
# at an existing directory. Quote if the path contains spaces.
TEST_VIDEOS_DIR="./input_videos"

# Absolute host path of the data directory, used by the Premiere XML export
# so it can locate originals on this machine.
HOST_DATA_ROOT="./data"

# Investigator name shown in the UI and stamped on markers.
INVESTIGATOR_NAME="Investigator"

# Diagnostic API gate. Off by default. Turn on (=1) only when you actively
# need /api/_diag/* or are running the optional macOS host-side workers.
ENABLE_DIAGNOSTICS=0

# Allow registering videos from ./input_videos without uploading (the
# default workflow for colleagues — drop your .mp4s in input_videos/, then
# bulk-register them from the Add Video panel). Set to 0 to lock down to
# upload-only ingest.
DEV_INGEST_FROM_PATH=1

# Log level (DEBUG, INFO, WARNING, ERROR).
LOG_LEVEL=INFO
EOF

# ------------------------------------------------------------------
# 9. launchers/ — double-clickable controls
# ------------------------------------------------------------------
# Files live in launchers/ (not the dist root) so the dist root stays a
# clean inventory of state, not a mix of state + executables. Each script
# `cd`s to the parent dir so docker-compose.yml and .env are still found.
# .command extension on macOS makes them run in Terminal on double-click;
# .bat is the Windows equivalent.
mkdir -p "$STAGE/launchers"

# start-with-acceleration.command — single click that brings up the docker
# stack AND spawns the host-side proxy + vision workers for THIS session.
# Workers are NOT installed as launchd jobs; PIDs go in .session-workers.pids
# and stop.command kills them. Use this when you want hardware accel without
# making the workers permanent.
cat > "$STAGE/launchers/start-with-acceleration.command" <<'EOF'
#!/usr/bin/env bash
# Video Explorer — start the docker stack AND the host-side accelerator
# workers (proxy: h264_videotoolbox; vision: MPS DINOv2) for THIS session.
#
# The workers are spawned in the background with PIDs captured in
# .session-workers.pids; stop.command reads that file and kills them. They
# are NOT installed as launchd jobs, so they don't survive a reboot — re-run
# this script next time you want them. If you want background launchd jobs
# instead, use scripts/install_{proxy,vision}_worker.sh.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
ENV_FILE=".env"
PIDS_FILE=".session-workers.pids"

if ! command -v docker >/dev/null 2>&1; then
    echo "Docker isn't installed. Install Docker Desktop and re-run." >&2
    exit 1
fi
if ! docker info >/dev/null 2>&1; then
    echo "Docker daemon isn't running. Start Docker Desktop and re-run." >&2
    exit 1
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
    echo "ffmpeg isn't on PATH. Run: brew install ffmpeg" >&2
    exit 1
fi

VENV_PY="$HOME/.video-explorer/vision-venv/bin/python"
if [ ! -x "$VENV_PY" ]; then
    echo "Vision venv missing at $VENV_PY." >&2
    echo "Run from the source repo: make install-vision-worker" >&2
    exit 1
fi

if launchctl list 2>/dev/null | grep -qE "com\.video-explorer\.(proxy|vision)-worker"; then
    cat >&2 <<MSG
Launchd-managed host workers are already loaded:
$(launchctl list 2>/dev/null | grep "com.video-explorer" | awk '{print "  " $3}')

This script starts session-only workers; running both would double-claim jobs.
Either use those (they're already running) or uninstall first:
  scripts/uninstall_proxy_launchd.sh
  scripts/uninstall_vision_worker.sh
MSG
    exit 1
fi

if [ -f "$PIDS_FILE" ]; then
    alive=()
    while IFS= read -r pid; do
        [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && alive+=("$pid")
    done < "$PIDS_FILE"
    if [ ${#alive[@]} -gt 0 ]; then
        echo "Session workers already running (pids: ${alive[*]})." >&2
        echo "Use stop.command first if you want a clean restart." >&2
        exit 1
    fi
    rm -f "$PIDS_FILE"
fi

set_env_var() {
    local key="$1" value="$2"
    if grep -qE "^${key}=" "$ENV_FILE"; then
        sed -e "s|^${key}=.*|${key}=${value}|" "$ENV_FILE" > "$ENV_FILE.tmp"
        mv "$ENV_FILE.tmp" "$ENV_FILE"
    elif grep -qE "^# *${key}=" "$ENV_FILE"; then
        sed -e "s|^# *${key}=.*|${key}=${value}|" "$ENV_FILE" > "$ENV_FILE.tmp"
        mv "$ENV_FILE.tmp" "$ENV_FILE"
    else
        printf '\n%s=%s\n' "$key" "$value" >> "$ENV_FILE"
    fi
}

echo ">> Configuring .env for host-worker mode"
set_env_var PROXY_MAX_CONCURRENCY 0
set_env_var VISION_MAX_CONCURRENCY 0
set_env_var ENABLE_DIAGNOSTICS 1

if [ ! -f .images_loaded ]; then
    echo ">> Loading bundled images (first run only — about 30 seconds)"
    docker load -i docker-images.tar.gz
    touch .images_loaded
fi

echo ">> Starting docker stack (with --force-recreate so .env is re-read)"
docker compose up -d --force-recreate

LOG_DIR="$ROOT/data/logs"
mkdir -p "$LOG_DIR"

echo ">> Starting host proxy worker (videotoolbox)"
nohup /usr/bin/env python3 "$ROOT/scripts/proxy_worker_host.py" \
    > "$LOG_DIR/proxy-worker-host.out.log" \
    2> "$LOG_DIR/proxy-worker-host.err.log" &
PROXY_PID=$!
disown $PROXY_PID
echo "$PROXY_PID" >> "$PIDS_FILE"

echo ">> Starting host vision worker (MPS)"
nohup "$VENV_PY" "$ROOT/scripts/vision_worker_host.py" \
    > "$LOG_DIR/vision-worker-host.out.log" \
    2> "$LOG_DIR/vision-worker-host.err.log" &
VISION_PID=$!
disown $VISION_PID
echo "$VISION_PID" >> "$PIDS_FILE"

cat <<MSG

>> Up. Visit http://localhost:7777
>> Workers running in background:
     proxy  pid=$PROXY_PID   log=data/logs/proxy-worker-host.{out,err}.log
     vision pid=$VISION_PID  log=data/logs/vision-worker-host.{out,err}.log
>> Logs:  launchers/logs.command           (docker stack)
>> Stop:  launchers/stop.command           (kills both workers + docker)

The workers will keep running after this terminal window closes; only
stop.command (or a reboot) brings them down.
MSG
EOF
chmod +x "$STAGE/launchers/start-with-acceleration.command"

# start-no-acceleration.command — pure container path. Use on Linux, Intel
# Macs, or whenever you don't want to install ffmpeg / the vision venv.
cat > "$STAGE/launchers/start-no-acceleration.command" <<'EOF'
#!/usr/bin/env bash
# Video Explorer — start the docker stack with the in-container worker
# handling EVERYTHING (libx264 proxies, CPU vision). No host workers spawned.
#
# Use this on Linux, on Intel Macs, or whenever you don't want to bother
# with brew install ffmpeg / make install-vision-worker. The container path
# is fully sufficient; it's just slower than h264_videotoolbox + MPS on
# Apple Silicon.
set -euo pipefail

cd "$(dirname "$0")/.."
ENV_FILE=".env"
PIDS_FILE=".session-workers.pids"

if ! command -v docker >/dev/null 2>&1; then
    echo "Docker isn't installed. Install Docker Desktop and re-run." >&2
    exit 1
fi
if ! docker info >/dev/null 2>&1; then
    echo "Docker daemon isn't running. Start Docker Desktop and re-run." >&2
    exit 1
fi

if [ -f "$PIDS_FILE" ]; then
    alive=()
    while IFS= read -r pid; do
        [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && alive+=("$pid")
    done < "$PIDS_FILE"
    if [ ${#alive[@]} -gt 0 ]; then
        cat >&2 <<MSG
Accelerated session workers are still running (pids: ${alive[*]}).
Run launchers/stop.command first, then re-run this script.
MSG
        exit 1
    fi
    rm -f "$PIDS_FILE"
fi

disable_env_var() {
    local key="$1"
    if grep -qE "^${key}=" "$ENV_FILE"; then
        sed -e "s|^${key}=|# ${key}=|" "$ENV_FILE" > "$ENV_FILE.tmp"
        mv "$ENV_FILE.tmp" "$ENV_FILE"
    fi
}

echo ">> Configuring .env for in-container mode"
disable_env_var PROXY_MAX_CONCURRENCY
disable_env_var VISION_MAX_CONCURRENCY

if [ ! -f .images_loaded ]; then
    echo ">> Loading bundled images (first run only — about 30 seconds)"
    docker load -i docker-images.tar.gz
    touch .images_loaded
fi

echo ">> Starting docker stack (with --force-recreate so .env is re-read)"
docker compose up -d --force-recreate

cat <<MSG

>> Up. Visit http://localhost:7777
>> Logs:  launchers/logs.command
>> Stop:  launchers/stop.command
MSG
EOF
chmod +x "$STAGE/launchers/start-no-acceleration.command"

# stop.command — graceful: SIGTERM the host workers (they finish current job
# and exit), then docker compose down.
cat > "$STAGE/launchers/stop.command" <<'EOF'
#!/usr/bin/env bash
# Video Explorer — graceful stop. Kills any session-only host workers (PIDs
# in .session-workers.pids), then docker compose down. Safe to re-run.
set -euo pipefail

cd "$(dirname "$0")/.."
PIDS_FILE=".session-workers.pids"

if [ -f "$PIDS_FILE" ]; then
    echo ">> Stopping session host workers"
    while IFS= read -r pid; do
        [ -z "$pid" ] && continue
        if kill -0 "$pid" 2>/dev/null; then
            kill -TERM "$pid" 2>/dev/null || true
            for _ in 1 2 3 4 5 6 7 8 9 10; do
                kill -0 "$pid" 2>/dev/null || break
                sleep 1
            done
            if kill -0 "$pid" 2>/dev/null; then
                echo "   pid $pid still alive after 10s — sending SIGKILL"
                kill -KILL "$pid" 2>/dev/null || true
            else
                echo "   pid $pid stopped"
            fi
        else
            echo "   pid $pid already gone"
        fi
    done < "$PIDS_FILE"
    rm -f "$PIDS_FILE"
fi

echo ">> Stopping docker stack"
docker compose down

echo ">> Done."
EOF
chmod +x "$STAGE/launchers/stop.command"

cat > "$STAGE/launchers/logs.command" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose logs -f "$@"
EOF
chmod +x "$STAGE/launchers/logs.command"

# Windows equivalents — same behaviour, .bat / PowerShell-friendly. Docker
# Desktop on Windows runs a Linux VM internally, so once the images are
# loaded the runtime contract is identical to macOS.
cat > "$STAGE/launchers/start.bat" <<'EOF'
@echo off
cd /d "%~dp0\.."

where docker >nul 2>&1
if errorlevel 1 (
    echo Docker isn't installed. Install Docker Desktop from https://docker.com/products/docker-desktop and re-run.
    pause
    exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
    echo Docker Desktop isn't running. Open Docker Desktop, wait for the whale icon to settle, then re-run this script.
    pause
    exit /b 1
)

if not exist .images_loaded (
    echo ^>^> Loading bundled images ^(first run only — about 30 seconds^)…
    docker load -i docker-images.tar.gz
    if errorlevel 1 exit /b 1
    type nul > .images_loaded
)

echo ^>^> Starting stack…
docker compose up -d
if errorlevel 1 exit /b 1

echo.
echo ^>^> Up. Visit http://localhost:7777
echo ^>^> Logs:  launchers\logs.bat
echo ^>^> Stop:  launchers\stop.bat
EOF

cat > "$STAGE/launchers/stop.bat" <<'EOF'
@echo off
cd /d "%~dp0\.."
docker compose down
EOF

cat > "$STAGE/launchers/logs.bat" <<'EOF'
@echo off
cd /d "%~dp0\.."
docker compose logs -f %*
EOF

# Render and bundle the launcher PDF guide. Re-rendering on every dist
# build keeps it in lockstep with the .command files alongside it.
echo "==> Building launcher-guide PDF"
bash "$REPO_ROOT/docs/launcher-guide/build.sh" >/dev/null
cp "$REPO_ROOT/docs/launcher-guide.pdf" "$STAGE/launcher-guide.pdf"

# ------------------------------------------------------------------
# 10. QUICKSTART for the colleague
# ------------------------------------------------------------------
cat > "$STAGE/QUICKSTART.md" <<'EOF'
# Video Explorer — Quickstart

Self-hosted video investigation tool. Runs entirely on your machine; nothing
leaves localhost.

## Prerequisites

- **Docker Desktop** (Mac, Windows, or Linux). https://docker.com/products/docker-desktop
- About 4 GB of free RAM and a few GB of disk for proxies/thumbnails.

That's it. The bundled tarball ships pre-built docker images and a static
frontend — no `npm`, no `pip`, no internet downloads required after extract.

## First run

### macOS — Apple Silicon with hardware acceleration

Double-click `launchers/start-with-acceleration.command` in Finder. This
spawns the host-side proxy (videotoolbox) and vision (MPS) workers for the
session, sets the env vars to cede those jobs to the host, and starts the
stack. Stop them all with `launchers/stop.command`.

Prerequisites for accelerated mode: `brew install ffmpeg` on the host, and
the vision venv installed via `make install-vision-worker` from the source
repo (one-time ~2 GB).

### macOS / Linux — basic (in-container only)

Double-click `launchers/start-no-acceleration.command` in Finder, or from
Terminal:

```bash
./launchers/start-no-acceleration.command
```

The in-container worker handles libx264 proxies and CPU vision. No host
dependencies beyond Docker Desktop.

### Windows

Double-click `launchers\start.bat` in Explorer, or from PowerShell:

```powershell
.\launchers\start.bat
```

(All platforms.) The first run loads the bundled images into Docker
(one-time, ~30 seconds), then starts the stack. Subsequent starts are
seconds. See `launcher-guide.pdf` for everything in `launchers/`.

Once you see the script print "Up. Visit http://localhost:7777", open:

**http://localhost:7777**

That's it. No login, no setup wizard.

## Adding videos

1. Drop your source files (.mp4, .mov, etc.) into `./input_videos/` next to
   this QUICKSTART. They are bind-mounted into the worker, **never modified**.
   The in-app "Register from path" affordance is on by default
   (`DEV_INGEST_FROM_PATH=1` in `.env`). Drag-and-drop upload also works.
2. In the app, create an incident, then either drag-and-drop the file
   onto the upload zone, or click the folder tree to bulk-register
   everything in `input_videos/`.

The ingest pipeline runs SHA-256 hash → ffprobe → 720p proxy → waveform →
thumbnails → motion → perceptual hash → DINOv2 embeddings. Each video is
playable as soon as the proxy completes (usually under a minute on a recent
laptop); other features light up as later jobs finish.

## Stopping / restarting

macOS / Linux:

```bash
./launchers/stop.command                       # stop everything (workers + docker)
./launchers/start-with-acceleration.command    # restart in accelerated mode
./launchers/start-no-acceleration.command      # restart in basic mode
./launchers/logs.command                       # tail logs from all services
./launchers/logs.command worker                # tail one service
```

Windows:

```powershell
.\launchers\stop.bat            ; stop, keep data
.\launchers\start.bat           ; start in background
.\launchers\logs.bat            ; tail logs
.\launchers\logs.bat worker     ; tail one service
```

Your data lives in `./data/` (SQLite DB + derived assets + originals).
Back this directory up to preserve incidents, markers, and proxies.

## Backup

```bash
docker compose exec backend sh -c \
    'mkdir -p /data/backups && sqlite3 /data/incidents.db ".backup /data/backups/incidents-$(date -u +%Y%m%dT%H%M%SZ).db"'
```

Plain copies of `data/incidents.db` are corrupt mid-write; this command
uses the official SQLite backup API.

## Troubleshooting

- **Port 7777 already in use** — edit the `ports:` line in `docker-compose.yml`
  to map a different host port (e.g. `127.0.0.1:8888:80`), then visit that
  port instead. Avoid Chrome's blocked range (6000–6010, 6665–6669, 6697).
- **Videos won't ingest** — confirm `./input_videos/` actually contains files.
- **Need to wipe everything** — `./launchers/stop.command && rm -rf data/* && ./launchers/start-no-acceleration.command (or start-with-acceleration.command)`.

## Apple Silicon hardware acceleration (optional)

Out of the box, video proxies are encoded with libx264 (CPU) inside Docker,
and visual-search runs on CPU torch. On Apple Silicon you can run two host
processes that use the Media Engine + MPS for ~5–8× faster proxy encodes and
~5× faster visual search. See `CLAUDE.md` → "Hardware acceleration on macOS"
for setup. Strictly optional — the container path always works.

## More docs

- `README.md` — short orientation, runbook, and troubleshooting.
- `CLAUDE.md` — full spec, architecture, and design rationale.
- `docs/user-guide.pdf` — investigator handbook (every shortcut, every
  panel, every workflow).
- `docs/project-brief.pdf` — stakeholder-facing brief: how the system
  works, how it was built, and a budget reference for what a comparable
  system would cost a conventional team.

## A note on safety

This is a hardened distribution: the diagnostic API and dev-ingest path
are **off by default** in the bundled `.env`. The stack only ever binds
`127.0.0.1`; the tool has no auth and is not safe to expose beyond
localhost.
EOF

# ------------------------------------------------------------------
# 10b. SETUP.md — platform-specific install/open instructions for the
# colleague receiving the tarball. Reads like a one-page handout.
# ------------------------------------------------------------------
cat > "$STAGE/SETUP.md" <<'EOF'
# Video Explorer — Setup

Step-by-step instructions for opening the tarball on macOS or Windows,
and getting to a running app.

This bundle ships with all docker images pre-built, so you don't need
internet access (after one-time install of Docker Desktop) and don't run
`npm`, `pip`, or `docker build` yourself.

---

## 1. Install Docker Desktop (one-time, both platforms)

Download and install **Docker Desktop**: <https://docker.com/products/docker-desktop>

- **macOS:** Open the downloaded `.dmg`, drag Docker to Applications, launch
  Docker from Applications. The whale icon appears in the menu bar; wait for
  it to stop animating before continuing.
- **Windows:** Run the installer. Docker Desktop may prompt you to enable
  WSL 2 — accept the prompt and follow the on-screen steps. After install,
  launch Docker Desktop. The whale icon appears in the system tray; wait
  for it to stop animating before continuing.

You only do this once per computer.

---

## 2. Extract the tarball

You'll see a file called `video-explorer.tar.gz`. Extract it.

### macOS

Double-click `video-explorer.tar.gz` in Finder. macOS extracts it into a
folder named `video-explorer/` next to the archive.

If double-clicking doesn't work (some setups don't auto-extract), open the
**Terminal** app and run:

```bash
cd ~/Downloads          # or wherever the tarball is
tar xzf video-explorer.tar.gz
cd video-explorer
```

### Windows

Right-click `video-explorer.tar.gz` → **Extract All…** (Windows 11 handles
`.tar.gz` natively. Windows 10 may need 7-Zip from <https://www.7-zip.org/>
— right-click the file → 7-Zip → Extract Here. Repeat for the inner
`.tar` if necessary.)

Open the extracted `video-explorer` folder.

---

## 3. Start the app

### macOS

Open the `launchers/` folder in Finder and **double-click `start.command`**.
A Terminal window opens, prints progress, then prints "Up. Visit
http://localhost:7777". From a terminal you can also run:

```bash
./launchers/start-no-acceleration.command (or start-with-acceleration.command)
```

If macOS quarantines the script ("cannot be opened because it is from an
unidentified developer"), right-click `start.command` → **Open** → click
**Open** again in the dialog. macOS remembers the choice.

### Windows

Open the `launchers\` folder in Explorer and **double-click `start.bat`**.
A console window opens; the first run loads the bundled docker images
(about 30 seconds), then starts the stack.

If Windows shows a SmartScreen warning ("Windows protected your PC"), click
**More info** → **Run anyway**. You can right-click `start.bat` →
**Properties** → **Unblock** to make this permanent.

---

## 4. Open the app

Once the script prints **`Up. Visit http://localhost:7777`**, open your
browser to that URL.

That's the whole setup. Bookmark it for future visits.

---

## Day-to-day use

| Action                      | macOS                              | Windows                          |
|-----------------------------|------------------------------------|----------------------------------|
| Start the app               | `launchers/start-no-acceleration.command (or start-with-acceleration.command)`          | `launchers\start.bat`            |
| Stop the app                | `launchers/stop.command`           | `launchers\stop.bat`             |
| Watch live logs             | `launchers/logs.command`           | `launchers\logs.bat`             |
| Watch one service           | `launchers/logs.command worker`    | `launchers\logs.bat worker`      |
| Open the app in your browser | http://localhost:7777            | http://localhost:7777            |

All four `.command` / `.bat` scripts are double-clickable from Finder /
Explorer. See `launcher-guide.pdf` for a full walkthrough.

The app keeps state across stops/starts. Stop it when you're not using it
to free up RAM; data lives in `data/` next to the script.

---

## Adding videos

Drop your source files (`.mp4`, `.mov`, etc.) into the `input_videos/`
folder next to the scripts. They are bind-mounted into the worker
container — **never modified** by the application.

In the app, create an incident, then drag-and-drop the file onto the
upload zone in the incident view. Each registered video kicks off the
ingest pipeline (hash → probe → 720p proxy → waveforms → thumbnails →
motion analysis → perceptual hash → DINOv2 embeddings) and progressively
unlocks playback, scrubbing, and cross-camera matching.

Bulk path-ingest from `input_videos/` is enabled by default
(`DEV_INGEST_FROM_PATH=1` in `.env`); the in-app folder tree picks
up everything you drop into that folder.

---

## Troubleshooting

- **"Docker daemon isn't running"** — open Docker Desktop and wait for
  the whale icon to settle before re-running the start script.
- **"Port 7777 already in use"** — another app is bound to the port.
  Edit `docker-compose.yml`, change the line `"127.0.0.1:7777:80"` to
  e.g. `"127.0.0.1:8888:80"`, then run the start launcher again. Avoid
  Chrome's blocked range (6000–6010, 6665–6669, 6697).
- **Browser shows "This site can't be reached"** — check the start
  script printed "Up." and that the port matches. If the stack is still
  warming up, give it ~10 seconds and refresh.
- **Need to reset everything** — stop the stack, delete the `data/`
  folder contents (`rm -rf data/*` on macOS, or right-click → delete in
  Windows Explorer), then start again.
- **App was running, stopped responding** — run the stop launcher,
  wait 3 seconds, run the start launcher again. The most common cause
  is a Docker Desktop update that restarted the daemon.

For deeper debugging, see `docs/user-guide.pdf` and the troubleshooting
section in `README.md`.

---

## Where things live

```
video-explorer/
├── launchers/                — double-clickable controls (start/stop/logs + acceleration toggles)
│   ├── start.command         — boot the stack (Mac/Linux)
│   ├── stop.command          — stop the stack
│   ├── logs.command          — tail logs
│   ├── enable-acceleration.command   — turn on host-side workers
│   ├── disable-acceleration.command  — back to all-in-container
│   └── *.bat                 — Windows equivalents
├── input_videos/             — drop your source files here
├── data/                     — DB + originals + derived assets (your work lives here)
├── docs/
│   ├── user-guide.pdf        — full investigator handbook
│   └── project-brief.pdf     — system overview for managers / funders
├── launcher-guide.pdf        — walkthrough for the launchers/ folder
├── docker-compose.yml        — stack definition
├── docker-images.tar.gz      — bundled images (loaded on first start)
├── frontend-dist/            — pre-built static SPA served by nginx
├── .env                      — config (paths, flags)
└── QUICKSTART.md             — this file's shorter cousin
```

`data/` is the only thing you need to back up. `originals/` inside it
holds the SHA-256 hashed evidence files — never modified by the app, and
the worker container has read-only access to them at the OS level.
EOF

echo "==> Building tarball $TARBALL"
( cd "$REPO_ROOT/dist" && tar czf "$DIST_NAME.tar.gz" "$DIST_NAME" )

SIZE=$(du -h "$TARBALL" | awk '{print $1}')
COUNT=$(find "$STAGE" -type f | wc -l | tr -d ' ')
IMG_SIZE=$(du -h "$STAGE/docker-images.tar.gz" | awk '{print $1}')
echo
echo "==> Done."
echo "    Stage:    $STAGE"
echo "    Tarball:  $TARBALL  ($SIZE, $COUNT files)"
echo "    Of which: docker-images.tar.gz = $IMG_SIZE"
echo
echo "Hand the tarball to your colleague. They run:"
echo "    tar xzf $DIST_NAME.tar.gz"
echo "    cd $DIST_NAME"
echo "    ./launchers/start-no-acceleration.command (or start-with-acceleration.command)          # or double-click in Finder"
echo "    # Visit http://localhost:7777"
