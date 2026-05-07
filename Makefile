# Video Explorer — convenience targets

.PHONY: up down build logs ps shell-backend shell-worker migrate test diag clean \
        backup proxy-worker install-proxy-launchd uninstall-proxy-launchd user-guide \
        project-brief docs \
        vision-worker install-vision-worker uninstall-vision-worker

up:
	docker compose up -d --build

down:
	docker compose down

build:
	docker compose build

logs:
	docker compose logs -f

logs-backend:
	docker compose logs -f backend

logs-worker:
	docker compose logs -f worker

logs-nginx:
	docker compose logs -f nginx

ps:
	docker compose ps

shell-backend:
	docker compose exec backend bash

shell-worker:
	docker compose exec worker bash

migrate:
	docker compose exec backend alembic upgrade head

migrate-new:
	@read -p "Migration message: " msg; \
	docker compose exec backend alembic revision --autogenerate -m "$$msg"

test-backend:
	docker compose exec backend pytest

test-worker:
	docker compose exec worker pytest tests/

test-frontend:
	docker compose exec frontend npm run test

# Diagnostic helpers
diag-health:
	@curl -s http://localhost/api/_diag/health/full | jq .

diag-config:
	@curl -s http://localhost/api/_diag/config | jq .

diag-jobs:
	@curl -s "http://localhost/api/_diag/jobs?limit=20" | jq .

diag-storage:
	@curl -s http://localhost/api/_diag/storage | jq .

# Nuke every proxy.mp4 across every incident. The Settings page has a button
# for this; this target is the equivalent for headless / CI use.
nuke-proxies:
	@curl -s -X DELETE "http://localhost/api/_diag/proxies" | jq .

# Host-side proxy worker (Apple Silicon hwaccel via h264_videotoolbox).
# See CLAUDE.md → "Hardware acceleration on macOS". Pair with
# PROXY_MAX_CONCURRENCY=0 in .env so the container's proxy pool stays empty.
proxy-worker:
	@command -v ffmpeg >/dev/null || { echo "ffmpeg not on PATH. Run: brew install ffmpeg" >&2; exit 1; }
	@chmod +x ./scripts/proxy_worker_host.py
	./scripts/proxy_worker_host.py

install-proxy-launchd:
	@./scripts/install_proxy_launchd.sh

uninstall-proxy-launchd:
	@./scripts/uninstall_proxy_launchd.sh

# Host-side vision worker (Apple Silicon MPS via torch.backends.mps).
# Pair with VISION_MAX_CONCURRENCY=0 in .env (the default) so the
# in-container vision pool stays empty. The setup script creates a
# user-level venv at ~/.video-explorer/vision-venv with torch +
# ultralytics + Pillow + numpy and pre-downloads the DINOv2 / YOLOv8
# weights. Foreground runs reuse the same venv.
vision-worker:
	@command -v ffmpeg >/dev/null || { echo "ffmpeg not on PATH. Run: brew install ffmpeg" >&2; exit 1; }
	@test -x "$$HOME/.video-explorer/vision-venv/bin/python" || { echo "Vision venv missing. Run: make install-vision-worker" >&2; exit 1; }
	@chmod +x ./scripts/vision_worker_host.py
	"$$HOME/.video-explorer/vision-venv/bin/python" ./scripts/vision_worker_host.py

install-vision-worker:
	@./scripts/install_vision_worker.sh

uninstall-vision-worker:
	@./scripts/uninstall_vision_worker.sh

# Render the end-user PDF guide (docs/user-guide.pdf).
# Uses WeasyPrint via pipx; auto-installs on first run.
user-guide:
	@bash docs/user-guide/build.sh

# Render the stakeholder-facing project brief PDF (docs/project-brief.pdf).
# Companion to the investigator user-guide; both share the WeasyPrint pipeline.
project-brief:
	@bash docs/project-brief/build.sh

# Build both PDFs.
docs: user-guide project-brief

# WAL-safe SQLite backup. Uses `sqlite3 .backup`, the only API guaranteed to
# produce a consistent snapshot while the DB is live. Plain file copies of
# data/incidents.db are corrupt because WAL pages live in -wal/-shm sidecars.
# Output: data/backups/incidents-<UTC>.db (kept; pruning is manual).
backup:
	@docker compose exec -T backend sh -c '\
		mkdir -p /data/backups && \
		ts=$$(date -u +%Y%m%dT%H%M%SZ) && \
		out="/data/backups/incidents-$$ts.db" && \
		sqlite3 /data/incidents.db ".backup $$out" && \
		echo "Backup written to $$out ($$(du -h $$out | cut -f1))" \
	'

# Reset local data — destructive!
clean:
	@echo "This will delete data/incidents.db and all derived assets but keep originals."
	@read -p "Type 'yes' to continue: " confirm; \
	if [ "$$confirm" = "yes" ]; then \
		docker compose down; \
		rm -rf data/incidents.db data/incidents.db-wal data/incidents.db-shm data/logs; \
		find data/incidents -type d -name derived -exec rm -rf {} + 2>/dev/null || true; \
		echo "Cleaned. Originals preserved at data/originals/."; \
	else \
		echo "Aborted."; \
	fi
