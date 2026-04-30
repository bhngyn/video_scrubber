# Video Explorer — convenience targets

.PHONY: up down build logs ps shell-backend shell-worker migrate test diag clean \
        proxy-worker install-proxy-launchd uninstall-proxy-launchd user-guide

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
	@curl -s http://localhost:666/api/_diag/health/full | jq .

diag-config:
	@curl -s http://localhost:666/api/_diag/config | jq .

diag-jobs:
	@curl -s "http://localhost:666/api/_diag/jobs?limit=20" | jq .

diag-storage:
	@curl -s http://localhost:666/api/_diag/storage | jq .

# Nuke every proxy.mp4 across every incident. The Settings page has a button
# for this; this target is the equivalent for headless / CI use.
nuke-proxies:
	@curl -s -X DELETE "http://localhost:666/api/_diag/proxies" | jq .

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

# Render the end-user PDF guide (docs/user-guide.pdf).
# Uses WeasyPrint via pipx; auto-installs on first run.
user-guide:
	@bash docs/user-guide/build.sh

# Reset local data — destructive!
clean:
	@echo "This will delete data/incidents.db and all derived assets but keep originals."
	@read -p "Type 'yes' to continue: " confirm; \
	if [ "$$confirm" = "yes" ]; then \
		docker compose down; \
		rm -rf data/incidents.db data/incidents.db-wal data/incidents.db-shm data/logs; \
		find data/incidents -type d -name derived -exec rm -rf {} + 2>/dev/null || true; \
		echo "Cleaned. Originals preserved."; \
	else \
		echo "Aborted."; \
	fi
