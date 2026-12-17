#!/usr/bin/env bash
# Real Docker lifecycle integration scenario for F-003.
# Reports a real skip only when Docker is unavailable in the environment.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "SKIP: Docker is not available in this environment; lifecycle scenario not run."
  exit 0
fi
WORK="$(mktemp -d)"
trap 'docker compose -f "$WORK/docker-compose.yaml" down >/dev/null 2>&1 || true; rm -rf "$WORK"; rm -f "$WORK"/*/ -r 2>/dev/null || true' EXIT
cp -R "$ROOT/." "$WORK/"
rm -rf "$WORK/data" "$WORK/.secrets" "$WORK/generated" "$WORK/docker-compose.yaml"
cd "$WORK"
mkdir -p "$WORK/host-a" "$WORK/host-b"
make init
make add-project NAME=alpha PROJECT_PATH="$WORK/host-a"
make add-project NAME=beta PROJECT_PATH="$WORK/host-b"
test -d "$WORK/host-a/.opencode"
echo "host-a" > "$WORK/host-a/.opencode/unmanaged.txt"
make authorized | tee /tmp/authorized-before.txt
grep -q "restart required\|not running" /tmp/authorized-before.txt
make restart
make authorized | tee /tmp/authorized-synced.txt
grep -q "in sync" /tmp/authorized-synced.txt
docker inspect changent-app --format '{{json .Mounts}}' > /tmp/mounts.json
python3 - "$WORK/access.json" /tmp/mounts.json <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1]))
mounts = json.load(open(sys.argv[2]))
dests = {m["Destination"] for m in mounts}
assert "/data" in dests and "/app/config/access.json" in dests and "/run/secrets/app_master_key" in dests
for p in manifest["projects"]:
    assert p["containerTargetPath"] in dests, p
PY
make remove-project NAME=alpha
make authorized | tee /tmp/authorized-after-remove.txt
grep -q "restart required" /tmp/authorized-after-remove.txt
make restart
make authorized | tee /tmp/authorized-final.txt
grep -q "in sync" /tmp/authorized-final.txt
if docker inspect changent-app --format '{{json .Mounts}}' | grep -q 'host-a/.opencode'; then
  echo "alpha target still mounted after removal" >&2; exit 1
fi
test -f "$WORK/host-a/.opencode/unmanaged.txt"
echo "Lifecycle scenario passed."
