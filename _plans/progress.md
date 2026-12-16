# Implementation Progress

| Field | Value |
| --- | --- |
| Plan | [`SPEC.md`](./SPEC.md) / [`features.json`](./features.json) / [`PROMPT.md`](./PROMPT.md) |
| Last updated | 2026-12-16 |
| Overall | **15 / 35 features done** |
| Current focus | None |
| Next eligible feature | **F-024 — Implement the apply engine and auto-apply queue** |

`features.json` is the authoritative state for each feature. This file records the current focus, evidence, verification history, decisions, blockers, and counts. Counts here must always match the JSON.

## Status by phase

| Phase | Name | Done | Total |
| --- | --- | ---: | ---: |
| 0 | Foundation and access boundary | 4 | 4 |
| 1 | Persistence and history | 2 | 2 |
| 2 | Library, profiles, and project state | 5 | 5 |
| 3 | Credentials | 2 | 2 |
| 4 | Compilation, apply, and rollback | 2 | 6 |
| 5 | Imports | 0 | 1 |
| 6 | User interface | 0 | 8 |
| 7 | Verification and operator delivery | 0 | 2 |
| 8 | Promotional website, open-source release, and final closure | 0 | 5 |
| **Total** | | **15** | **35** |

## Completed

- **F-023 — Managed ownership, staging, journaling, and crash recovery.** Added migrations for `managed_entries`, encrypted `pre_images`, and `apply_journals`; `PreImageStore` (AES-256-GCM opaque content-addressed pre-images, server-only reveal, metadata-only listing); and `Materializer` with per-project locking, symlink refusal, unmanaged collision checks, explicit config takeover capturing encrypted baseline before first write, ownership-aware next-managed/stale records, owner-only in-target staging/backup dirs, fsynced staged files, durable SQLite commit point, idempotent roll-forward replacement/removal/verification, stale managed file/empty-dir cleanup preserving unmanaged siblings, mode management (0600/0700 secret trees, 0755 executable, safe write bits), journal discard before commit, startup `recoverAll`, stale staging reconciliation, and `recovery_required` handling. Wired into services/startup and compiler preview managed-file/config state. Tests cover ownership/unmanaged preservation, config takeover baseline encryption/plaintext scan, collisions/symlinks, stale skill/agent/context removal with unmanaged siblings, mode transitions, every pre/post-commit fault stage with restart recovery, crash-during-recovery idempotence, unrecoverable journals, and orphan staging cleanup.
- **F-022 — Deterministic compilation, conflict detection, and preview.** Added pure `Compiler` over Current refs and an injected repository/resolver: resolves pinned or latest-at-start item versions, validates all item categories (archived/missing content, config keys, agent frontmatter, SKILL.md metadata/path safety), detects duplicate root config keys naming every conflicting block (case-sensitive, no merge/last-wins), generates sorted `instructions` paths, sorts JSON keys recursively with two-space pretty output and trailing newline, applies empty-config/managed-config write rules, resolves credentials structurally with all issues collected, produces deterministic sorted file/directory manifests with resolved and logical hashes/templates and secret/executable modes, and preserves binaries untouched. `buildPreview` emits logical manifests/diffs without resolved secret values or resolved content hashes for secret-bearing files. Added `CompilerService` adapter over Library/VersionStore/blob/vault plus `/api/projects/:projectId/compile-preview`. Tests cover determinism, conflicts, pins, missing credentials/malformed placeholders, mode rules, binary bypass, preview redaction/diff, and zero database/target side effects.
- **F-021 — Placeholder parsing, credential resolution, and redaction rules.** Added shared single-pass placeholder grammar (`placeholders.ts`) supporting `{{secret:name}}` (letter-first, max 128, case-sensitive), `{{{{secret:name}}}}` literal escapes, malformed/unclosed diagnostics without values, and non-recursive rendering. `SecretResolver` resolves UTF-8 text, JSON string nodes/keys (structural escaping for quotes/newlines), and skips binary buffers; project override precedes global; collects missing/malformed/errors with never-value diagnostics, maps vault unavailability separately, marks secret-bearing outputs, and never produces previews with resolved content. Tests are table-driven over grammar edge cases, multi-error collection, binary bypass, quotes/newlines, credential values resembling placeholders, sentinel absence from errors/previews/revisions/API metadata, and override precedence with the real vault.
- **F-020 — Encrypted credential vault and write-only API.** Added `credentials` migration and `CredentialVault` using AES-256-GCM with unique 12-byte nonces and AAD bound to scope/project/name; master key read only from the secret mount (never copied to `/data`), with missing/invalid key and authentication-failure handling yielding generic `vault_unavailable` status. Supports global values and per-project overrides with override-first server-only resolution, write-only create/replace/list/usage/delete APIs, metadata-only `credential.set`/`credential.deleted` revisions, usage computed from unresolved templates and Project Current, and bootstrap vault status. Tests use a unique sentinel to verify absent plaintext across API responses, revisions, SQLite/WAL/blobs/temp files and absence of key material in `/data`, plus nonce uniqueness, scope precedence, wrong-key/tamper failures, missing-key startup, and concurrent updates.
- **F-016 — Per-project Current, headless state, pinning, and apply triggers.** Added shared project-state schemas, baseline column migration, and `ProjectService` for manifest projects: independent per-project Current refs with optional pinned version IDs, immediate persisted toggles/pins/update-to-latest/auto-apply with `rev:<seq>` state tokens and stale-state checks, profile matching by enabled item IDs plus absence of pins (headless otherwise), pending-update detection via recorded baselines (pinned refs unaffected), Save Current as profile (new unique profile, no overwrite), profile-apply preview requiring confirmation on differing/headless/pinned Current, preflight-ready Current replacement with latest refs, applied-version recording, and affected-project trigger sets for item/credential/Current changes including escaped-placeholder exclusion. Added `/api/projects/:projectId` state/toggle/pin/update-to-latest/auto-apply/save-as-profile/preview routes and tests covering two projects, pins, headless transitions, triggers, and profile apply behavior.
- **F-015 — Saved profiles as global templates.** Added shared profile schemas, `ProfileService` with unique case-insensitive names, optional descriptions, per-category enabled item sets, create/rename/clone/archive, immediate persisted toggles with expected-state `rev:<seq>` tokens and `profile.*` revisions, active/inactive derivation from non-archived library items, archived-item selection blocking, archive always allowed without touching project Current, history pagination, and `/api/profiles` CRUD/toggle/clone/archive/history routes. Tests cover duplicate names, independent selections across profiles, immediate revision history and stale toggles, archive exclusion/blocking, and unchanged project state.
- **F-014 — Skill-bundle library APIs and safe bundle ingestion.** Added `SkillIngestor` streaming ZIP/folder uploads into unique owner-only `/data/tmp` quarantine directories with cleanup on success/failure, zip-slip/traversal/symlink/special-file/duplicate-NFC/depth/count/per-file 10 MiB/bundle 25 MiB validation, hard-link rejection on scanned trees, bounded extraction, binary detection (never decoded/templated), and executable mode preservation (0644/0755 only). `SkillService` creates skill items from ZIP/folder bundles with sanitized provenance, stores immutable file blobs and deterministic manifests, lists/reads files, serves binary downloads, and edits/adds/removes UTF-8 text files as new immutable versions while preserving binary/executable siblings and requiring valid root `SKILL.md` metadata. Added multipart upload/file/edit APIs and tests for ZIP/folder success, all adversarial cases, binary round-trips, modes, immutable versions, and cleanup.
- **F-013 — Custom agent library and validation.** Added YAML-frontmatter agent validation (`agent-validation.ts`) pinned to OpenCode 1.19.6 (requires description, validates mode primary/subagent/all, rejects malformed/unclosed frontmatter and reserved built-in agent names, size limit 1 MiB), agent create/edit/version-history/archive through the library service, multipart `.md` upload route with sanitized original filename, provenance (`source: upload`), and validation, plus representative fixtures under `packages/server/test/fixtures/agents/` and `docs/opencode-version.md`. Tests cover valid/malformed/reserved fixtures, version immutability, archive, and multipart upload field-level errors.
- **F-012 — Config-block and context-document library APIs.** Added `items` migration tables, shared Zod item schemas (`items.ts`), `LibraryService` with config-block and context-document create/get/edit-as-new-version/version history/archive, immutable slugs and display-name edits, config-key validation (non-empty, <=128, no control chars, reserved `instructions`), JSON values, UTF-8 Markdown bodies, placeholder templates untouched, reference-aware archive blocking with profile/project IDs, archived exclusion, unattached/reference counts, bounded search/filter/pagination, and stable errors. Registered `/api/items` routes with CSRF, bootstrap storage service wiring, and Zod validation mapping. Tests cover validation, duplicate slugs, equal keys across blocks, immutable versions, stale tokens, archive blocking/release, pagination, and real HTTP flows.
- **F-011 — Immutable versions, append-only revisions, and concurrency tokens.** Added `revisions` and `versions` tables with SQLite triggers rejecting UPDATE/DELETE, plus `RevisionService` (monotonic UUID/sequence revisions, parent links, paginated bounded listings, project filtering, generic `appendRestore` with `restoredFrom`) and `VersionStore` (immutable numbered content-addressed records). Shared `revisions.ts` defines kinds/schemas, ETag-style `rev:<seq>` state tokens with `stale_state` rejection, and recursive payload redaction validator rejecting credential value fields. Tests cover monotonicity across restart, SQL immutability, stale concurrent writers, restore links, payload redaction, and listing bounds.
- **F-010 — Implement durable storage, migrations, and content-addressed blobs.** `packages/server/src/storage/database.ts` opens SQLite in WAL mode with synchronous FULL, creates owner-only `/data` subdirectories (0700/0600), runs transactional migrations with pre-migration backups for destructive changes, and provides rollback-safe logical transactions. `storage/blobs.ts` stores immutable SHA-256 blobs with temp-write/fsync/rename/fsync-directory/read-back verification, deduplication, fault-injection hooks, and stale temp cleanup. `better-sqlite3` added to the server package. Tests cover init/reopen idempotency, permission bits, migration rollback, destructive backup, transaction rollback, blob dedup/verification, and interrupted writes.
- **F-004 — Enforce local API boundary and single-instance behavior.** `packages/server/src/security.ts` validates loopback Host and same-origin Origin, enforces per-session CSRF token (`x-changent-csrf` from `GET /api/bootstrap`) on mutating API methods, disables CORS, and sets CSP/nosniff/frame-deny/referrer headers on SPA, API, and error responses. `targets.ts` resolves projects exclusively from the runtime manifest, derives `/targets/<id>/.opencode`, rejects traversal, malformed IDs, and symlinked targets/ancestors. `lock.ts` holds an exclusive data-directory lock with clean release and stale-lock handling; production startup exits clearly on a second instance. Added bootstrap/projects/target-status endpoints. Tests cover real HTTP Host/Origin/CSRF, traversal encodings, symlinks, headers, and duplicate process startup.
- **F-003 — Implement the Makefile lifecycle and authorization report.** Root `Makefile` with `init`, `start`, `stop`, `restart` (`up -d --build --force-recreate` after regenerating artifacts), `status`, `logs`, `authorized`, `add-project`, `remove-project`, `test`, `test-host`, `test-browser`, `e2e-lifecycle`. `scripts/verify-make-lifecycle.sh` exercises the real Docker lifecycle with a disposable workspace (real skip when Docker is unavailable); CLI reports running container state with clean fallback when Docker is absent.
- **F-002 — Build the host access manifest, generator, and container isolation.** Python stdlib host tool in `tools/access/` (`core.py`, `cli.py`): strict `access.json` v1 validation (unknown fields, UUID/slug/derived paths, duplicate IDs/slugs/targets), validated add/remove project with `.opencode` creation only when absent (mode 0775) and rollback, deterministic Compose and runtime manifest generation, idempotent 32-byte mode-0600 master key, atomic multi-file writes with rollback, and `authorized`/`status` output comparing running mounts. Tests in `tools/access/tests/test_access.py`.
- **F-001 — Scaffold the application and quality gates.** npm-workspaces monorepo (`packages/shared`, `packages/server`, `packages/web`), strict TypeScript, ESLint flat config, Vitest, Vite React SPA, Fastify server serving `GET /api/health` through shared Zod schema and built SPA, multi-stage non-root `Dockerfile` with configurable `PORT`, `.dockerignore`, Playwright smoke test, and container smoke script with Docker-unavailable skip. Runtime dependency lockfile committed.

## In progress

_None._

## Blocked

_None._

## Verification log

| Date | Feature | Command | Result |
| --- | --- | --- | --- |
| 2026-12-16 | F-023 | `npm run test -w @changent/server` | Pass (78 tests incl. 9 materializer tests: takeover/collisions/symlinks, modes/skills/stale cleanup, pre/post-commit crash recovery at every stage, recovery idempotence, unrecoverable journal, orphan cleanup) |
| 2026-12-16 | F-023 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-022 | `npm run test -w @changent/server` | Pass (69 tests incl. 7 compiler tests: determinism/order, config/empty rules, conflicts/case, pins/archived/missing, credential/malformed collection, skill modes/binary, preview zero side effects) |
| 2026-12-16 | F-022 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-021 | `npm run test -w @changent/server` | Pass (62 tests incl. 7 placeholder/resolver tests: grammar, escaped literals, non-recursive, JSON escaping, errors, binary, sentinel/override) |
| 2026-12-16 | F-021 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-020 | `npm run test -w @changent/server` | Pass (55 tests incl. 5 vault tests: precedence/nonces, usage/delete, missing/wrong key/tamper, sentinel/master-key scan, write-only HTTP/concurrent API) |
| 2026-12-16 | F-020 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-016 | `npm run test -w @changent/server` | Pass (50 tests incl. 5 project-state tests: independent Current/matching, pending/pins, save-as-profile, profile preview/replacement, trigger sets) |
| 2026-12-16 | F-016 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-015 | `npm run test -w @changent/server` | Pass (45 tests incl. 4 profile tests: names/clone/archive, independent toggles/stale, active-inactive/archive blocking, project isolation) |
| 2026-12-16 | F-015 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-014 | `npm run test -w @changent/server` | Pass (41 tests incl. 6 skill tests: ZIP/folder ingestion, limits/attacks, hard link/symlink, binary/exec modes, versioned edits, HTTP upload/download) |
| 2026-12-16 | F-014 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-013 | `npm run test -w @changent/server` | Pass (35 tests incl. 3 agent tests: fixtures, versioning, multipart upload/reserved/size) |
| 2026-12-16 | F-013 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-012 | `npm run test -w @changent/server` | Pass (32 tests incl. 6 library tests: validation, versions, archive refs, pagination, HTTP API) |
| 2026-12-16 | F-012 | `npm run lint && npm run typecheck && npm run test && npm run build` | Pass |
| 2026-12-16 | F-011 | `npm run test -w @changent/server` | Pass (26 tests incl. 5 revision/version tests: immutability, restart monotonicity, stale tokens, redaction, restore, pagination) |
| 2026-12-16 | F-011 | `npm run lint && npm run typecheck && npm run test` | Pass |
| 2026-12-16 | F-010 | `npm run test -w @changent/server` | Pass (storage 8 tests: WAL init, permissions, migration rollback, destructive backup, blob fault injection/dedup/cleanup) |
| 2026-12-16 | F-004 | `npm run lint && npm run typecheck && npm run test` | Pass (server 13 tests incl. real HTTP listener, Host/Origin/CSRF, symlink/traversal, duplicate instance; shared 1; web 1) |
| 2026-12-16 | F-004 | Second server process against same DATA_DIR | Pass: exits 3 with SingleInstanceError message |
| 2026-12-16 | F-001 | `npm install && npm run lint && npm run typecheck && npm run test && npm run build` | Pass (lint clean, typecheck clean, shared 1, server 3, web 1 tests passed, production build OK) |
| 2026-12-16 | F-001 | `PORT=3100 node packages/server/dist/index.js` + curl `/api/health` and `/` | Pass (`{"status":"ok","name":"Changent","version":"1.0.0","opencodeVersion":"1.19.6"}`, SPA served) |
| 2026-12-16 | F-001 | `npx playwright test` against local server | Pass (1 shell test) |
| 2026-12-16 | F-001 | `node scripts/container-check.mjs` | Real SKIP: Docker not installed in environment |
| 2026-12-16 | F-002 | `python3 -m unittest discover -s tools/access/tests` | Pass (23 tests: malformed manifests, path validation, atomic rollback, deterministic generation, key preservation, mount exactness) |
| 2026-12-16 | F-002 | `python3 -m coverage run --branch -m unittest discover -s tools/access/tests && python3 -m coverage report --include='tools/access/*'` | Pass: `core.py` 98% branch, `cli.py` 93%, total 98% |
| 2026-12-16 | F-003 | `python3 -m unittest discover -s tools/access/tests` | Pass (24 tests incl. container-state and CLI status) |
| 2026-12-16 | F-003 | `make init && make status && make authorized` in temp state | Pass: key/artifacts created, truthful not-running output |
| 2026-12-16 | F-003 | `make e2e-lifecycle` (`scripts/verify-make-lifecycle.sh`) | Real SKIP: Docker not installed in environment (full scenario script ready for Docker hosts) |

## Decisions and clarifications

- **2026-12-16 — Planning baseline created.** The specification, feature breakdown, progress tracker, and implementation prompt were written under `_plans/`. No application code exists and no features are marked complete.
- **2026-12-16 — Plan extended with the final public-release phase.** Phase 8 and F-060–F-063 add the Changent promotional site under `web/`, MIT licensing, documentation/examples, and release/download packaging; the final audit F-052 now depends on them. The copied `web/` directory is legacy input only and is scheduled for full replacement in F-060; nothing in it is authorized or reused as application code.
- **2026-12-16 — Environment note.** Docker is not installed in the implementation environment. Container verification is implemented and run with a real skip only when Docker is unavailable; recorded in progress.

## Notes for the next session

- Read `_plans/SPEC.md` first, then the selected feature in `_plans/features.json`, then `_plans/PROMPT.md`.
- Existing `web/` is legacy Next.js input; replaced in F-060.
