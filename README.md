# Changent

Changent is a local-only web control panel for **project-scoped OpenCode custom configuration**. It lets you curate reusable config blocks, context documents, custom skills, and custom agents in a library, compose them into saved profiles or per-project Current selections, and apply the result predictably to `<project>/.opencode/` for each authorized project.

Changent manages configuration files only. It does not run OpenCode, start sessions, or switch an agent in a running session. Applying writes files to disk; OpenCode must be restarted or reloaded (or a new session started) to pick up changes.

## Prerequisites

- Linux (or Docker Desktop with Linux containers)
- GNU Make, Docker Engine with Compose v2
- Python 3.11+ for the bundled host access tool (Python standard library only)
- Node.js 22 LTS only for local development and tests; the production container is self-contained

## First run and host workflow

```bash
make init
make add-project NAME=my-project PROJECT_PATH=/absolute/path/to/project
make restart
make status
make authorized
```

- `make init` creates `data/`, `data/tmp/`, generated artifacts, an empty `access.json` if absent, and a 32-byte random master key at `.secrets/master.key` (mode 0600). It never overwrites an existing key.
- `make add-project NAME=<slug> PROJECT_PATH=<absolute-project-path>` validates the path and slug, creates `<path>/.opencode` only when absent, updates `access.json`, `docker-compose.yaml`, and `generated/runtime-access.json` atomically, and prints the new project ID plus `make restart`. It never starts, stops, or recreates the container.
- `make restart` regenerates artifacts, builds the current source, and **recreates** the container with `docker compose up -d --build --force-recreate` so mount changes take effect.
- `make authorized` lists the application data mount, secret, manifest, and every project target with read-only/read-write mode, then compares them with the running container (`in sync`, `restart required`, or `not running`). It never prints key material or credential values.
- `make remove-project NAME=<slug>` or `make remove-project ID=<uuid>` revokes authorization without deleting host files or application history and prints `make restart`. Re-adding a removed path creates a new project ID.
- Other lifecycle commands: `make start`, `make stop` (preserves `data/` and the key), `make status`, `make logs`, `make test`.

The container is published on loopback only (`127.0.0.1:3000` by default; override with `CHANGENT_PORT`). There are no user accounts; do not expose it to LAN or the Internet.

## Where files live and what is managed

- Application state: `./data` mounted at `/data` (SQLite database, content-addressed blobs, encrypted credential vault, temporary uploads, locks).
- Runtime authorization manifest: `./generated/runtime-access.json` mounted read-only at `/app/config/access.json`.
- Master key: `./.secrets/master.key` supplied only as a read-only Docker secret at `/run/secrets/app_master_key`; it is never copied into `data/`.
- Project target: each authorized project's `<path>/.opencode` mounted at `/targets/<project-id>/.opencode`, read-write.

Changent owns only `opencode.json`, `context/<slug>.md`, `skills/<slug>/...`, and `agents/<slug>.md` paths that it created or explicitly took over. Generated `opencode.json` uses full replacement (no merging, no hidden base config, no last-wins key conflicts; duplicate root keys block apply and name each block). Other files and directories in `.opencode/` are unmanaged and are never overwritten, renamed, deleted, or chmodded. Existing config takeover is explicit and captures an encrypted baseline pre-image. Slug collisions with unmanaged paths block apply.

## Library, profiles, Current, and apply semantics

- **Library items** are global, immutable versions of config blocks, context documents, custom skills, and custom agents. Editing creates a new version. Items start **Unattached** until enabled somewhere.
- **Profiles** are global saved templates. Toggling items in a profile saves immediately and never changes any project. Applying a profile to a project is explicit: it validates the resulting selection first, replaces that project's Current with latest-version item IDs (removing pins), and applies immediately even when auto-apply is off.
- **Current** is per-project and independent. It may be **Headless** (matching no saved profile). Current can hold **Pinned** references from project rollback; pinned references do not follow later library versions until **Update to latest** or a profile apply.
- **Apply** is manual by default. **Auto-apply** is a persisted per-project switch that applies only changes affecting that project (Current changes, unpinned item versions used by Current, referenced credential changes, or turning auto-apply on with pending work). Auto-apply pauses on external drift and resumes after resolution.
- A successful apply records a snapshot with resolved item versions, managed path hashes/modes, secret-bearing flags, and pre-image identifiers — never rendered secret-bearing bodies. Idempotency keys prevent duplicate applies/restores on retry.
- **External drift** (modified/missing/added managed files, mode changes, symlinks, type changes) blocks apply and auto-apply until resolved through explicit **Overwrite with app state**, **Restore last applied**, or **Cancel / edit Current**. Overwrite/restore capture encrypted drift pre-images first and never follow symlinks.

## Secrets and key handling

Credential placeholders use `{{secret:name}}`; escape a literal with `{{{{secret:name}}}}`. Credentials are global with optional per-project overrides (override wins). Values are write-only: no response, log, error, revision, snapshot, preview, diff, URL, or browser storage ever contains a value; resolution happens only server-side where needed.

The vault uses authenticated encryption with unique nonces unlocked automatically from the host secret mount. Missing/tampered key material puts the vault in an **unavailable** state: the app starts, reports remediation without cryptographic detail, non-secret features work, and applies needing credentials are blocked.

**Back up `.secrets/master.key` separately from `data/`.** Exporting/copying `data/` excludes the master key. Losing the key makes stored credential values and encrypted baseline/drift pre-images unrecoverable; restoring `data/` without the original key preserves non-secret state only, and replacing a lost key requires clearing/re-adding vault entries.

## History, rollback, and restore

All logical changes and successful applies append revisions; history is never rewritten or deleted. Project restore creates a new pinned Current from an earlier apply snapshot and applies using **current credential values** (historical credential values are not retained; a missing current credential blocks restore and names the key). Item restore appends a new latest version with old content/provenance; profile restore appends a new profile revision with the old selection while leaving project Currents unchanged (projects can become Headless). Archiving items/profiles is terminal and keeps history. Baseline and drift pre-images are encrypted safety backups, not logical restore points, and are never returned by the API.

## Imports and uploads

- Skills accept ZIP or folder upload into a bounded `/data/tmp` quarantine with zip-slip, symlink, hard-link, special-file, duplicate-path, count/depth, 10 MiB/file, and 25 MiB/bundle limits. Imported code is never executed; binary files are opaque assets; Markdown is never rendered as raw HTML.
- Public GitHub imports (skill bundle or agent `.md`) resolve refs to a pinned commit SHA, restrict requests to allowlisted GitHub HTTPS hosts across bounded redirects/timeouts/download limits, show previews before commit, require an explicit subpath when ambiguous, and never auto-update or auto-enable. Private repositories and non-GitHub hosts are rejected.

## Recovery, troubleshooting, and limitations

- **Target unavailable**: verify the host mount exists and is a directory (not a symlink), then run `make authorized` / `make restart`. Other projects stay usable.
- **Recovery required**: an unrecoverable apply journal is reported per project without secret diagnostics and blocks further applies. Check host target availability/permissions and restart the app; recoverable committed journals roll forward automatically on startup.
- **Blocked apply**: resolve config-key conflicts, add missing credentials on Secrets, rename/unmanaged collision paths on the host, or resolve drift.
- **Vault unavailable**: check `.secrets/master.key` exists (32 bytes, mode 0600) and run `make restart`.
- **Restart required in `make authorized`**: run `make restart` after `make add-project`/`make remove-project`.
- The app is a single instance per data directory; a second instance refuses to start with a clear lock error.
- Version 1 non-goals: global OpenCode config, built-in agents/skills, arbitrary config files outside managed paths, JSONC merging, private Git hosts, automatic GitHub updates, secret reveal/download, historical secret rollback, master-key rotation UI, multi-user/remote access, and running or reloading OpenCode.

## Development and tests

```bash
npm install
npm run lint && npm run typecheck && npm run test && npm run build
npm run test:coverage      # compiler/resolver/materializer >=90% branches
npm run test:browser       # Playwright + axe accessibility
npm run test:container     # Docker smoke (real skip if Docker unavailable)
npm run test:container:e2e # real-container E2E/security/recovery/persistence matrix
npm run test:all
```

More detail for operators is in [`docs/operator.md`](./docs/operator.md). The public website lives separately under `web/` and never mounts application data or calls the app runtime. Changent is MIT licensed (see [`LICENSE`](./LICENSE)).

## Public links

- Website and documentation: `web/` (primary landing page, docs, copyable examples, SEO/discovery assets)
- GitHub repository: <https://github.com/tellscode/changent>
- Releases: <https://github.com/tellscode/changent/releases/latest>
- Examples: see `web/next-app/src/content/examples.ts` and the `/examples` route
- Issues and contributions: <https://github.com/tellscode/changent/issues>
- License: MIT — free and open source; use it, change it, share it. See [`LICENSE`](./LICENSE).
- Release packaging and maintainer checklist: [`docs/release.md`](./docs/release.md)

![Changent project workspace](web/next-app/public/screenshots/current-workspace.png)
