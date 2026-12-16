#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "SKIP: Docker is not available in this environment; release smoke procedure not run."
  exit 0
fi
echo "Running release smoke on a clean source copy via the real-container E2E procedure..."
node "$ROOT/scripts/container-e2e.mjs"
