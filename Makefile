.DEFAULT_GOAL := help
.PHONY: help install dev test typecheck build image up down logs

help: ## Show this help
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'

install: ## Install app dependencies
	cd app && npm ci

dev: ## Run the app with hot reload (needs Redis on localhost:6379)
	cd app && ALLOW_SAME_IP_MATCH=true ADMIN_TOKEN=dev-admin-token npm run dev

test: ## Run the test suite
	cd app && npm test

typecheck: ## Type-check
	cd app && npm run typecheck

build: ## Compile TypeScript
	cd app && npm run build

image: ## Build the Docker image locally
	docker build -t anonymous-chat:local app

up: ## Run the full production stack locally (needs deploy/.env, DOMAIN=localhost)
	cd deploy && docker compose up -d

down: ## Stop the local stack
	cd deploy && docker compose down

logs: ## Tail app logs from the local stack
	cd deploy && docker compose logs -f app
