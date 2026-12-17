SHELL := /bin/bash
.DEFAULT_GOAL := help

export APP_UID ?= $(shell id -u)
export APP_GID ?= $(shell id -g)
export CHANGENT_PORT ?= 3000

ACCESS := python3 tools/access/cli.py

.PHONY: help init start stop restart status logs authorized add-project remove-project test test-host test-browser e2e-lifecycle

ifeq ($(origin PATH),command line)
$(error Do not pass PATH=... as a make variable (it overrides the shell PATH). Use PROJECT_PATH=<absolute-project-path> instead.)
endif

help:
	@echo "Changent host commands:"
	@echo "  make init                              Create data/, generated artifacts, and master key if absent"
	@echo "  make start                             Initialize, build if needed, and start detached"
	@echo "  make stop                              Stop and remove container (keeps data, key, host projects)"
	@echo "  make restart                           Regenerate artifacts, rebuild, and recreate container"
	@echo "  make status                            Show container state, URL, mount sync, and key status"
	@echo "  make logs                              Follow application logs"
	@echo "  make authorized                        Show authorized mounts and compare with running container"
	@echo "  make add-project NAME=<slug> PROJECT_PATH=<abs> Authorize a project (run make restart afterwards)"
	@echo "  make remove-project NAME=<slug>|ID=<uuid> Remove authorization without deleting data (run make restart afterwards)"
	@echo "  make test                              Run local server, shared, web, and host-tool tests"
	@echo "  make e2e-lifecycle                     Docker lifecycle integration scenario (requires Docker)"
	@echo "  make test-browser                      Playwright application browser tests (requires local server)"

init:
	@$(ACCESS) init

start: init
	docker compose up -d --build

stop:
	@if docker inspect changent-app >/dev/null 2>&1; then docker compose down; else echo "Changent container is not running."; fi

restart: init
	@$(ACCESS) generate
	docker compose up -d --build --force-recreate

status:
	@$(ACCESS) status

logs:
	docker compose logs -f changent

authorized:
	@$(ACCESS) authorized

add-project:
	@if [ -z "$(NAME)" ] || [ -z "$(PROJECT_PATH)" ]; then echo "Usage: make add-project NAME=<slug> PROJECT_PATH=<absolute-project-path>" >&2; exit 2; fi
	@$(ACCESS) add-project --name "$(NAME)" --path "$(PROJECT_PATH)"

remove-project:
	@if [ -n "$(NAME)" ] && [ -n "$(ID)" ]; then echo "Specify exactly one of NAME or ID" >&2; exit 2; fi
	@if [ -z "$(NAME)" ] && [ -z "$(ID)" ]; then echo "Usage: make remove-project NAME=<slug> | ID=<uuid>" >&2; exit 2; fi
	@if [ -n "$(NAME)" ]; then $(ACCESS) remove-project --name "$(NAME)"; else $(ACCESS) remove-project --id "$(ID)"; fi

test-host:
	python3 -m unittest discover -s tools/access/tests

test:
	npm run lint
	npm run typecheck
	npm run test
	npm run build
	python3 -m unittest discover -s tools/access/tests

test-browser:
	npm run test:browser

e2e-lifecycle:
	bash scripts/verify-make-lifecycle.sh

.PHONY: site-dev site-build site-up site-down site-test
SITE_COMPOSE := docker compose -f web/docker-compose.dev.yml
SITE_PROD_COMPOSE := docker compose -f web/docker-compose.prod.yml

site-dev:
	cd web && docker compose -f docker-compose.dev.yml up --build

site-build:
	cd web/next-app && npm ci && npm run build

site-up:
	cd web && docker compose -f docker-compose.prod.yml up --build -d

site-down:
	cd web && docker compose -f docker-compose.prod.yml down

site-test:
	cd web/next-app && npm run lint && npm run typecheck && npm run test && npm run build && npm run test:e2e
	node scripts/site-container-check.mjs
