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

WORKDIR /app/backend
EXPOSE 8000
