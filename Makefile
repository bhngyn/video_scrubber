# Sasha — convenience targets

.PHONY: up down build logs ps shell-backend shell-worker migrate test diag clean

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

test-frontend:
	docker compose exec frontend npm run test

# Diagnostic helpers
diag-health:
	@curl -s http://localhost/api/_diag/health/full | jq .

diag-config:
	@curl -s http://localhost/api/_diag/config | jq .

diag-jobs:
	@curl -s "http://localhost/api/_diag/jobs?limit=20" | jq .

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
