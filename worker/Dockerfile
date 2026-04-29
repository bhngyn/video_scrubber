FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# ffmpeg + ffprobe + sqlite3 for diag.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg sqlite3 curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Shared package.
COPY common /app/common
RUN pip install --no-cache-dir -e /app/common

COPY worker/requirements.txt /app/worker/requirements.txt
RUN pip install --no-cache-dir -r /app/worker/requirements.txt

COPY worker /app/worker

WORKDIR /app/worker
