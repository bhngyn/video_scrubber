FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# System deps. ffmpeg is needed by visual-search endpoints to extract a
# single frame from the proxy before handing the JPEG to the host vision
# worker for embedding (the heavy torch path stays on the host worker;
# only frame extraction lives in the backend). sqlite3 is for diag.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg sqlite3 curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install shared package first (changes least often).
COPY common /app/common
RUN pip install --no-cache-dir -e /app/common

# Backend deps.
COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt

# Source is bind-mounted at runtime in compose; copy here for non-compose builds.
COPY backend /app/backend

# Run as a non-root user (CLAUDE.md production audit). UID 1000 matches the
# common Linux default; on Docker Desktop (Mac/Windows) UID translation is
# transparent. On Linux native, ensure the host ./data tree is writable by
# UID 1000 — `sudo chown -R 1000:1000 data/` is the typical fix.
RUN useradd --uid 1000 --user-group --no-create-home --shell /sbin/nologin appuser \
    && chown -R appuser:appuser /app
USER appuser:appuser

WORKDIR /app/backend
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8000/api/health || exit 1
