# Release checklist

The download is a **source release**, not a binary installer or hosted trial. Users unpack it and run locally with Docker.

## Maintainer release steps (manual; not performed by automation)

1. Ensure the repository is clean and all checks pass:
   ```bash
   npm ci
   npm run test:all
   cd web/next-app && npm ci && npm run lint && npm run typecheck && npm run test && npm run build && npm run test:e2e && cd ../..
   node scripts/release-archive.mjs --out /tmp/opencode/changent-release
   node scripts/verify-release-archive.mjs /tmp/opencode/changent-release
   ```
2. Confirm `LICENSE`, package `license: MIT` fields, README/site links, and the canonical repository URL (<https://github.com/tellscode/changent>) and default download URL (<https://github.com/tellscode/changent/releases/latest>) are unchanged.
3. Commit the version bump (root `package.json` version), tag, and push the tag from a machine with repository credentials:
   ```bash
   git tag -a v1.0.0 -m "Changent v1.0.0"
   git push origin v1.0.0
   ```
4. The `.github/workflows/release.yml` tag workflow builds the source archive with checksum, runs the quality gates, and uploads `changent-v1.0.0.tar.gz` and `changent-v1.0.0.tar.gz.sha256` to the GitHub Release for that tag.
5. Post-publish link check: verify <https://github.com/tellscode/changent/releases/latest> resolves and the Download action on the live site points to it. The site build default already targets that URL; no code change is needed after publishing.

Implementation environments do not push tags, publish releases, or contact the real GitHub repository. Release workflow construction and local dry-run verification are complete in the repository; publishing remains a maintainer action.

## What the archive contains

`scripts/release-archive.mjs` builds a tar.gz from an explicit allowlist:

- application source (`packages/`, `tools/`, `scripts/`, `e2e/`, `docs/`, root config and lockfiles)
- `Makefile`, `Dockerfile`, `.dockerignore`, `LICENSE`, `README.md`
- website source under `web/` (excluding dependencies/build caches/env/test output/runtime lookalikes)

It excludes `.git`, `data/`, `.secrets/`, runtime/generated files (`access.json`, `docker-compose.yaml`, `generated/`), `.env` files (except public `.env.example`), `node_modules/`, `.next/`, `dist/`, coverage/test reports, target `.opencode/` directories, release archives, and any host project targets. `scripts/verify-release-archive.mjs` and automated tests check required entries, forbidden entries, checksum validity, and sentinel absence.
