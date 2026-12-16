# SPEC — Changent

| Field | Value |
| --- | --- |
| Version | 1.0 |
| Date | 2026-12-16 |
| Status | Implementation baseline |
| Public name | Changent |
| Canonical repository | <https://github.com/tellscode/changent> |
| Companions | [`features.json`](./features.json), [`progress.md`](./progress.md), [`PROMPT.md`](./PROMPT.md) |

This document is the authoritative description of **what** the application must do. The implementation prompt and feature list describe how the work is tracked; they do not override this specification.

The words **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are normative. A statement without one of these words is still a requirement when it appears in an acceptance criterion.

Where a question was left open during planning, this specification records the chosen default in [§13](#13-decisions-and-non-goals). Those choices are deliberate and should not be reopened during implementation unless they make an acceptance criterion impossible.

---

## 1. Purpose and boundaries

### 1.1 Product

The application is a **local-only web control panel for OpenCode configuration**. It lets a developer curate reusable configuration items, compose them into profiles, and materialize a selected subset into the project-scoped `.opencode/` directory of one or more projects.

It is not an agent runtime, chat client, session manager, or process supervisor. OpenCode runs independently. A separate public promotional and documentation site under `web/` presents the project and its MIT license; it is not part of the local application's runtime boundary ([§14](#14-promotional-website-documentation-and-open-source-release)).

The central promise is:

> A toggle in the UI leads to predictable, reviewable, atomically applied changes in the managed project files, and every materialized state can be faithfully restored.

### 1.2 Configuration scope

- The unit of live configuration is a **project directory** containing an `.opencode/` directory. A project may be any directory on the host chosen by the user; it need not be a Git repository.
- The application manages **project-level configuration only**. It MUST NOT offer a global `~/.config/opencode` target in version 1. A profile may be reused across projects, but each project keeps its own applied state.
- The application manages **custom additions only**: user-authored config blocks, context documents, custom skills, and custom agents. It MUST NOT manage built-in OpenCode agents, built-in skills, or OpenCode itself.
- The application replaces its generated `opencode.json` wholesale. It does not merge into unrelated configuration files at project root.
- OpenCode ignores or discovers files according to its own rules. The application MUST accurately state that applying changes to disk does **not** reload an already-running OpenCode process or switch the agent in an active session. The UI must tell the user to restart/reload OpenCode (or start a new session) when appropriate.

### 1.3 Definition of done for a change

A configuration change is complete only when all of the following are true:

1. The logical state change is durably recorded as a new revision.
2. The desired managed files compile without validation errors, conflicts, or unresolved credentials.
3. The files are staged and committed to the project mount using the protocol in [§6](#6-project-file-contract-and-materialization).
4. An apply snapshot records the exact item versions, file hashes, and modes that were written, without recording credential values.
5. The UI reflects whether the live files are up to date, pending, blocked, or externally modified.

---

## 2. Terminology

| Term | Meaning |
| --- | --- |
| **Item** | A library object in one of four categories: config block, context document, skill bundle, or agent file. |
| **Version** | An immutable snapshot of an item's content. Editing an item creates a new version. |
| **Library** | The global collection of items and their versions. Items may be unattached to any profile. |
| **Profile** | A named, saved selection of library items across all four categories. A profile is a template, not live state. |
| **Current** | The per-project working selection. It references enabled library items and may also contain changes not saved in any profile. |
| **Headless** | A Current selection that is not represented by any saved profile. The items still exist in the library; only a saved selection is missing. |
| **Pinned reference** | A reference in Current to a specific item version, normally created by a rollback. A normal reference follows the item's latest version. |
| **Desired state** | The compiled file set derived from Current at a point in time. |
| **Applied state** | The last successfully materialized desired state for a project. |
| **Apply** | The action that stages and commits desired files to a project's `.opencode/` target and records a snapshot. |
| **Managed path** | A path inside a project target that the application created or explicitly took ownership of and may replace or remove. |
| **Unmanaged path** | Any other path. The application must never modify or delete it. |
| **Target** | The single authorized host directory `<project>/.opencode`, mounted read-write at `/targets/<project-id>/.opencode`. |
| **Access manifest** | The host-owned list of authorized projects and their mounts, stored outside the container's writable data volume. |
| **Revision** | An append-only record of a committed logical or materialization change. |
| **Snapshot** | The information needed to understand or restore a revision. It never contains plaintext credentials. |
| **Baseline pre-image** | Encrypted bytes of an existing file captured when the application first takes ownership of that path. |

---

## 3. Operating model

### 3.1 Library, profiles, and projects

The domain has three levels:

```text
Library item (immutable versions)
        │ referenced by stable item ID
        ▼
Saved profile (named template)
        │ explicit "Apply profile to project"
        ▼
Project Current ──compile──▶ Desired files ──apply──▶ <project>/.opencode/
        ▲                                                │
        └──────────── per-project, independent ─────────┘
```

- **Library items are global.** An item is created once and can be reused by any number of profiles and projects. Editing an item creates a new version; it does not create a copy.
- **Profiles are global templates.** Each profile has a stable ID, unique name, optional description, and an enabled-item set. Toggling an item in a profile saves immediately and creates a profile revision. Archived items are not available for new selection.
- **Projects are independent live targets.** Every authorized project has its own Current selection, applied state, auto-apply setting, managed-path record, drift status, and history. Applying the same profile to two projects gives them two independent Current states.
- **Library-only items are allowed.** A newly created or imported item is available in the library and as an inactive item in every tab, but is not enabled in any profile or project until the user enables it. Such an item is **unattached**. If it is enabled in a project's Current without being saved into a profile, that project's selection is **headless** under the definition in §2; the item itself still exists only once in the global library.

### 3.2 How tabs and Active/Inactive work

For a project, the UI shows one **Current** tab and one tab per saved, non-archived profile.

- Every tab has four category sections: **Config**, **Context**, **Skills**, and **Agents**.
- Each section has an **Active** group (items enabled in that tab's selection) and an **Inactive** group (all non-archived library items of that category that are not enabled there).
- Toggling in **Current** changes that project's durable Current state. It does not change any profile.
- Toggling in a **profile** changes that saved template. It does not change any project that was previously applied from it. Such a project keeps its copied Current and becomes headless relative to the edited profile.
- Toggling a library-only item into Current does not attach it to a profile. It becomes part of the project's headless Current.
- The project page shows whether Current exactly matches a saved profile. Matching is by enabled item IDs and the absence of pinned references; content-version differences do not break the match. If no profile matches, the state is shown as **Headless**.

A profile is **applied to a project** with an explicit action. That action:

1. Validates the profile's resulting selection before changing Current (compile preflight).
2. Replaces the project's Current with the profile's enabled item IDs at their latest versions, removing any pins.
3. Applies the resulting desired state even when auto-apply is off.
4. Records the resulting revision. If preflight fails, Current and live files are unchanged.

If the project's Current differs from the profile being applied, including any headless selection, the UI MUST confirm before replacing it. Applying a profile never edits the profile or any other project.

"Save Current as profile" creates a new profile containing the enabled item IDs at latest-version references. It drops version pins. Existing profiles are never overwritten implicitly.

### 3.3 Current, pinning, and headless states

A reference in Current has an item ID and an optional version ID.

- **No version ID:** follow the item's latest version. This is the normal state.
- **With version ID:** pinned to a concrete version. Pinned references allow a project rollback to reproduce an older composition without rewinding the library for everyone.

A library edit creates a new latest version. Unpinned Current references automatically become **pending update** in that project. Pinned references do not. The UI shows pinned cards and offers **Update to latest**, which removes the pin and is treated as a Current change.

A Current selection is persisted immediately on every toggle or pin change. Persisting Current is not the same as applying it. With auto-apply off, a pending apply remains until the user presses Apply. With auto-apply on, the change triggers the apply queue as described below.

### 3.4 When apply is triggered

There is one **Apply** action and one **Auto-apply** switch per project. The switch is persisted server-side and defaults to off.

An apply is requested when:

- the user presses **Apply** on the Current tab;
- the user invokes **Apply profile to project** (this always applies once);
- auto-apply is on and any of these happen:
  - Current's enabled refs, pins, or pinned versions change;
  - an unpinned item used by Current gets a new version;
  - a credential value used by Current changes;
  - auto-apply is switched from off to on while changes are pending.

Toggling in a profile tab, editing a profile, editing a library item that is not used by Current, or changing a secret not referenced by Current never triggers a project apply directly.

Auto-apply is evaluated per affected project. If an item used by three auto-apply projects changes, each project is queued independently. A failure in one project never blocks another.

### 3.5 Apply and failure behavior

- The compile step resolves all enabled references at the start of the apply. The apply result records the exact versions used.
- Applies for one project are serialized by a per-project lock. If auto-apply requests arrive while an apply is running, requests may be coalesced into the latest Current state; the final applied files must match the latest Current state that was eligible at completion. Explicit applies are never silently discarded.
- A validation failure, config-key conflict, unresolved credential, unmanaged-path collision, unresolved drift, or unavailable target blocks the apply before any target file is touched. Current remains as saved; the last applied files remain unchanged; the UI shows a blocked state with an actionable reason.
- If a failure occurs during the commit protocol after its commit point, recovery is governed by [§6.5](#65-staging-and-commit-protocol). The UI MUST NOT report success until recovery completes.
- Every successful apply creates an apply snapshot. Failed attempts are retained in an operation log with non-secret diagnostics, but do not create a successful applied state.

### 3.6 Snapshots and rollback in one paragraph

Every committed logical change and every successful apply appends a revision. Restoring anything creates a **new** revision; history is never rewritten or deleted. Restoring a project returns it to an earlier composition, pinning the item versions from that point and applying them using current credential values. Restoring an item or profile changes only that library object. Details are in [§8](#8-history-snapshots-and-rollback).

---

## 4. Security and access boundary

The security model is **capability by mount plus application-level path confinement**. The container is not trusted with anything outside its explicitly mounted data and target roots, and the server never accepts filesystem paths from the browser.

### 4.1 Runtime mounts

The application container MUST receive only:

| Mount | Mode | Purpose |
| --- | --- | --- |
| Host `./data` → `/data` | read-write | Application database, content-addressed blobs for items and snapshots, encrypted credential vault, temporary uploads, locks. |
| Generated runtime access manifest → `/app/config/access.json` | read-only | Authoritative list of projects for this container instance. |
| Each project's `<host-project>/.opencode` → `/targets/<project-id>/.opencode` | read-write | The only live files the application may write. |
| Master-key Docker secret → `/run/secrets/app_master_key` | read-only | 32 random bytes used by the credential vault. Not part of the data volume. |

The container MUST NOT receive the workspace root, the user's home directory, host project roots, the Docker socket, source repositories, or any other writable host path. `docker-compose.yaml` and the host tools MAY be in the workspace; the running application may not read them.

### 4.2 Authorization is host-owned

- The host file `access.json` is the single source of truth for authorized projects. It is not editable from inside the application.
- `tools/access` and the Makefile are the only supported ways to change it. They validate input, generate `docker-compose.yaml`, and generate the runtime manifest.
- Adding or removing authorization requires the container to be recreated. The UI only reports what the current runtime manifest exposes.
- Project IDs are generated UUIDs. Container target paths are derived from IDs, never from names or user paths.
- The server resolves every target path from the runtime manifest and validates containment beneath `/targets/<project-id>/.opencode`. API routes accept item, profile, and project IDs, never relative or absolute filesystem paths. Uploaded archive names are data, never host paths.
- No request may cause the application to open a path outside `/data`, `/tmp`, and the target root for the referenced project.

### 4.3 Host filesystem rules

- Symbolic links are never followed inside targets. A project target, a managed path, or any ancestor within `.opencode/` that is a symlink is treated as unavailable/conflicting, not traversed.
- Created files and directories use the modes defined in [§6.6](#66-file-modes-and-ownership).
- An unmanaged path is never overwritten, renamed, deleted, or chmodded. Collisions are reported and block the apply.
- Removing a project from the access manifest never deletes host files or application history. After recreation it is simply no longer visible as a target.
- Adding a project creates `<path>/.opencode` only when it is absent. If it is a file or symlink, the command fails.

### 4.4 Local HTTP surface

- The web server binds to loopback inside the published port; Compose publishes it as `127.0.0.1:<port>:<internal-port>` by default. The application is not designed for LAN or Internet exposure and has no user accounts.
- APIs accept same-origin requests only. Mutating requests require a per-session CSRF token obtained from the bootstrap endpoint. The server validates `Host` and, when present, `Origin`. CORS is disabled.
- DNS-rebinding protection is part of the `Host` check. The SPA includes a restrictive Content-Security-Policy, `X-Content-Type-Options: nosniff`, frame denial, and a referrer policy.
- Request bodies, archives, and uploads are size-limited. Multipart uploads are streamed only to `/data/tmp`, never directly into a target.
- Imported text is never rendered as raw HTML. Markdown previews, if offered, sanitize active content. The server never executes imported scripts, installs dependencies, or invokes Git hooks.
- The application is a single instance per data directory. It obtains an exclusive lock in `/data` at startup and refuses to run concurrently with another instance using the same data volume.

### 4.5 Container hardening baseline

The generated Compose file runs the application as the host UID/GID supplied by the Makefile (configurable with `APP_UID`/`APP_GID`), with a read-only root filesystem, a `tmpfs` for `/tmp`, all Linux capabilities dropped, and `no-new-privileges`. Only the mounts in §4.1 are declared. Docker logs contain no credential values. The image contains no compiler toolchain, package manager cache, or source checkout beyond the built application.

### 4.6 Network use

The application needs no network access for its core features. GitHub import uses outbound HTTPS only, through a dedicated client that accepts GitHub hosts from §9.2 and rejects other destinations, including after redirects. There is no generic URL-fetch or proxy endpoint.

---

## 5. Deployment and host workflow

### 5.1 Host prerequisites and source of truth

Supported host environment: Linux (or Docker Desktop with Linux containers), GNU Make, Docker Engine/Compose v2, and Python 3.11+ for the bundled host tool. The host tool uses only the Python standard library. The container image is self-contained.

Host-owned files:

```text
workspace/
  Makefile
  access.json                    # source of truth for authorization
  docker-compose.yaml            # generated; do not hand-edit
  .secrets/master.key            # generated, mode 0600, never in ./data
  generated/runtime-access.json  # generated and mounted read-only
  tools/access/...               # host tool
  data/                          # application data, created on init
```

`docker-compose.yaml` and `generated/runtime-access.json` are deterministic transformations of `access.json` plus the master key. Running `make restart` regenerates them before recreating. Hand edits to generated files are overwritten and are not authoritative.

`access.json` schema (version 1):

```json
{
  "schemaVersion": 1,
  "projects": [
    {
      "id": "UUID",
      "name": "human readable label",
      "slug": "unique-lowercase-slug",
      "hostProjectPath": "/absolute/path/to/project",
      "hostTargetPath": "/absolute/path/to/project/.opencode",
      "containerTargetPath": "/targets/UUID/.opencode"
    }
  ]
}
```

`hostTargetPath` must equal `<hostProjectPath>/.opencode`. `containerTargetPath` is derived. Unknown fields or invalid schema are fatal to deployment generation, not ignored.

### 5.2 Make targets

The Makefile MUST provide at least:

| Target | Behavior |
| --- | --- |
| `make init` | Idempotently create `data/`, upload temp directory, generated artifacts, and a master key if none exists. Never overwrite an existing key. |
| `make start` | Run init if needed, regenerate artifacts, build the image if needed, and start the stack detached. |
| `make stop` | Stop and remove the running container while preserving `data/`, the key, and host project files. |
| `make restart` | Regenerate artifacts, build the current source, and **recreate** the container with `docker compose up -d --force-recreate` (or equivalent). It MUST NOT rely on `docker compose restart`, which does not apply mount changes. |
| `make status` | Show container state, local URL, whether the running configuration matches the generated mounts, and the key status. |
| `make logs` | Follow application logs. |
| `make authorized` | List every runtime-authorized project target and the application data, manifest, and secret mounts, with read-only/read-write mode. Compare declared mounts with the running container and flag “restart required” for pending additions/removals. |
| `make add-project NAME=<slug> PATH=<absolute-project-path>` | Validate and authorize a project; create `<path>/.opencode` if absent; update `access.json`, `docker-compose.yaml`, and the runtime manifest. Does not recreate the container. Prints the new project ID and the next command (`make restart`). |
| `make remove-project NAME=<slug>` | Remove authorization and regenerate artifacts. Keeps host files and application data. Does not recreate the container; prints the next command. |
| `make remove-project ID=<uuid>` | Same, by project ID. |
| `make test` | Run the repository's local test suite as defined by the implementation. |

Additional development targets are allowed. Website convenience targets are specified in [§14.4](#144-docker-and-source-structure) and MUST NOT alter application mounts, authorization, containers, or data. A Make target that mutates authorization MUST fail atomically, leaving all generated files unchanged if validation fails.

### 5.3 Adding and removing access

`add-project` MUST:

- require an absolute, normalized project path that exists and is a directory;
- reject duplicate slugs, duplicate host target paths, slug collisions differing only by case, paths containing symlinked `.opencode`, and a `.opencode` path that exists but is not a directory;
- create `.opencode` with mode allowing the configured app UID/GID to write; if it cannot, fail with a remediation message;
- never delete or modify existing files inside `.opencode` except creating the directory itself;
- update the three host artifacts in one recoverable operation;
- never start, stop, or recreate a container.

`remove-project` updates the same artifacts atomically and never deletes host or application data. Re-adding a removed path creates a new project ID; old history remains retained under the old ID and is not shown for the new project.

### 5.4 Authorized report

`make authorized` is both a declaration list and an audit aid. It prints:

- application data mount (`/data`, read-write);
- master key secret (read-only);
- runtime access manifest (read-only);
- every project: name, ID, host `.opencode`, container target, mode;
- a comparison against the running container's actual mounts, if one exists, with three outcomes: **in sync**, **restart required** (desired differs from running), or **not running**;
- a non-zero warning marker when running mounts differ. It must not print key material or credential values.

### 5.5 First-run behavior

With no projects authorized, the app still starts. The UI shows setup instructions and the exact host commands. A project declared in the manifest whose target mount is missing/unavailable appears with an unavailable status and cannot be applied to. The app does not try to create an unmounted host path.

---

## 6. Project file contract and materialization

### 6.1 Target layout

A target root is `/targets/<project-id>/.opencode`. The application owns only the following namespaces:

```text
<target-root>/
  opencode.json              # managed only after creation or explicit takeover
  context/<slug>.md          # one file per active context document
  skills/<slug>/...          # one directory per active skill bundle
  agents/<slug>.md           # one file per active agent
```

- File and directory slugs are immutable after item creation, lower-case, and match `^[a-z0-9]+(?:-[a-z0-9]+)*$`. Display names remain editable.
- `opencode.json` is generated JSON, not JSONC. Root project `opencode.json` or `opencode.jsonc` files are outside the target and never read or modified; if a root `opencode.json` exists, the UI warns that OpenCode may also load it.
- Other files and directories in the target — including commands, plugins, tools, and manually created skills/agents — are unmanaged. The app may list their names as unmanaged information but must not expose a write operation for them.
- If an enabled item's slug would collide with an unmanaged path, the apply is blocked. The application does not rename or delete the unmanaged path.

### 6.2 Item content rules

**Config blocks**

- A block has a display name, one root-level key, and one JSON value. It cannot contribute multiple keys.
- The key is a non-empty UTF-8 string of at most 128 characters with no control characters. The reserved key `instructions` is forbidden.
- The value may be any JSON value (object, array, string, number, boolean, null), including strings containing credential placeholders.
- Multiple library blocks may use the same key. They conflict only when enabled together in one applied selection. There is no deep merge, ordering rule, or last-wins behavior; the apply is blocked and every conflicting block is named.
- Config keys are case-sensitive.

**Context documents**

- A context item is one UTF-8 Markdown document. It may contain credential placeholders.
- Active context documents are compiled into the generated `instructions` array as project-relative paths in the form `.opencode/context/<slug>.md`, sorted by slug. The array is omitted when no context document is active.
- `instructions` is generated solely by the application and cannot be supplied by a config block.

**Agent files**

- An agent item is one Markdown file with YAML frontmatter, validated against the OpenCode version pinned by the implementation (at minimum the metadata OpenCode requires to discover the agent).
- The whole file content is user-editable. Frontmatter errors block save. The item slug is also the materialized filename stem.
- Only custom agents are valid items; reserved built-in agent names are rejected by validation.

**Skill bundles**

- A skill item is a directory whose root contains `SKILL.md` with valid YAML frontmatter, including the name and description OpenCode requires. Other regular files and subdirectories are preserved.
- Validation rejects symlinks, hard links, device/FIFO entries, absolute or `..` paths, duplicate normalized paths, more than 1,000 files, depth beyond 10, any file over 10 MiB, and bundles over 25 MiB uncompressed. Limits are constants documented in the UI error.
- Text files may contain credential placeholders. Binary files are copied byte-for-byte and never templated. Executable bits on regular files are preserved when safe (no setuid/setgid/sticky bits).
- The application never executes bundle scripts and must not claim to have vetted their behavior.

### 6.3 Compilation

Compilation is a pure operation over a project's Current snapshot and has no filesystem side effects.

1. Resolve each enabled reference to a concrete immutable item version: the pinned version if present, otherwise the latest version at the start of the operation.
2. Validate every resolved item. Reject archived items, invalid content, and missing content.
3. Build the config object from enabled config blocks. Reject duplicate root keys and the reserved key. Add generated `instructions` for active context documents. Object keys are serialized in lexicographic order; there is no hidden base configuration. The output format is two-space pretty-printed JSON with a trailing newline.
4. Add one context file per active context document and one agent file per active agent.
5. Add one skill directory per active skill bundle.
6. Resolve credential placeholders according to [§7](#7-secrets-and-the-credential-manager). Resolution happens in memory. Validation failures are collected and reported together.
7. Produce a deterministic manifest of every desired file and directory with relative paths, content hashes after secret resolution, logical hashes/templates for preview, and modes. No unresolved, unescaped `{{secret:` token may remain in a rendered text file; escaped literals are emitted as ordinary text and are never rescanned.

The generated `opencode.json` is written whenever the project has at least one active config block or context document, or the config path is already managed. Removing the last config block and context document from a project whose config is managed rewrites it as `{}` plus newline. A project that has never managed config and has none active does not get an `opencode.json`.

Full replacement means: keys and context entries absent from the desired state are absent from the generated file after apply. Nothing from the previous generated file survives unless it is in the new desired state. Unmanaged files elsewhere in `.opencode/` are untouched.

The exact OpenCode-compatible shape of generated `instructions` and frontmatter validation MUST be checked against a pinned, documented OpenCode version. The implementation records that version and keeps representative fixtures in its test suite.

### 6.4 Managed ownership

For each project, the data store records the relative paths the application owns after the last successful apply, together with their content hash and mode. Only these paths may be removed or replaced without further confirmation.

- A managed skill directory is owned as a whole tree; files added to or removed from it externally count as drift.
- An unmanaged path at `opencode.json` blocks first write until the user explicitly chooses **Take over and replace config**. That action captures an encrypted baseline pre-image (if a regular file exists) before the first write, then records the path as managed. It never follows symlinks.
- Collisions at `context/`, `skills/`, or `agents/` are never auto-adopted. The user can rename the library item's slug or resolve the host file manually.
- Managed files that are no longer desired are removed after the new state commits. Empty managed subdirectories may be removed; unmanaged entries in a directory prevent removal of that directory.

### 6.5 Staging and commit protocol

Applying a project is a journaled operation:

1. Acquire the project lock. Snapshot Current and the referenced item versions.
2. Compile, validate, check credentials, check ownership collisions, and check drift. Failure here changes nothing.
3. Create a durable apply intent containing project ID, desired manifest, non-secret metadata, and an idempotency key.
4. Stage every new file and directory on the same filesystem as the target (inside the target mount, under a unique temporary prefix), write file contents, fsync files, and fsync affected directories. Preserve previous managed entries by moving them to a temporary backup location only when needed.
5. Write the durable **commit point**. Before this point, a crash leaves the old live state intact and recovery discards staging. At and after this point, recovery rolls the staged state forward to the desired state, replacing or removing managed entries and cleaning staging/backup directories. Recovery is idempotent.
6. Verify the resulting managed tree matches the desired manifest. Record the apply snapshot and clear the journal. Success is not reported before this verification and journal completion.
7. On startup, recover unfinished journals before accepting mutations for that project. An unrecoverable journal puts the project in **recovery required**, blocks applies, and reports a non-secret diagnosis.

Multiple files cannot be swapped atomically as one filesystem operation. The guarantee is therefore: no partial state becomes the reported applied state, pre-commit failures leave live files untouched, committed operations converge after retry/restart, and recovery is automatic. The UI must not imply instantaneous atomic visibility to a concurrent OpenCode process that reads files mid-commit.

Temporary files can contain resolved credentials. They are created with owner-only permissions, are never included in snapshots/logs, and are removed on success or recovery. Staging leftovers that are not referenced by an active journal are cleaned during reconciliation.

### 6.6 File modes and ownership

- Directories created without secret-bearing descendants: `0755`; owner-writable. Files without resolved credentials: `0644`, except regular files imported as executable may be `0755`.
- Any file containing a resolved credential is written with mode `0600`; a containing managed directory whose tree includes such a file is `0700` while that is true. Re-evaluate directory modes when files change.
- No managed file may have group/other write permissions; no setuid/setgid bits survive. Owner is the container's configured UID/GID.
- All created content must be encodable as UTF-8 unless it is an imported binary asset copied unchanged.

### 6.7 External drift

After each successful apply, the file manifest hashes (computed from bytes written) and modes are stored. A target is drifted when a managed path is missing, has different content or mode, or a managed directory tree contains added/removed entries compared with the snapshot. Unmanaged paths do not cause drift.

- Drift is detected at startup, before every apply, when viewing project history/status, and by a lightweight check when the project page polls or is refreshed. File watching is not required for correctness.
- When drift exists, auto-apply pauses for that project. It resumes automatically after resolution.
- Explicit apply is blocked until every drift is resolved through one of:
  - **Overwrite with app state**: capture an encrypted pre-image of each drifted managed path/file set, then re-apply the desired state. This is the normal full-replacement path and requires explicit confirmation naming the paths.
  - **Restore last applied**: rebuild the last successful applied file set from logical state (if it can be compiled with current credentials) and overwrite drift, with the same pre-image capture. If credentials required by that state are missing, this option reports the missing key.
  - **Edit Current / cancel**: no target changes. There is no automatic import of external edits into the library in version 1.
- Drifted pre-images are encrypted-at-rest recovery data. They are never returned by the API and are excluded from diffs. The UI may list that a backup exists. Baseline pre-images and drift pre-images are safety backups, not part of the logical rollback timeline in version 1.
- If a drifted path was deleted externally, no pre-image exists; the app states that.

### 6.8 Reconciliation and unavailable targets

At startup the app reconciles runtime manifest, target existence, journals, managed records, and drift. Missing mounts or a missing target are project-level availability errors, not permission to create directories outside the mount. Applying to an unavailable project is blocked. Unmanaged information never causes an automatic file operation.

---

## 7. Secrets and the credential manager

### 7.1 Placeholder syntax

Credential references use an unambiguous, environment-variable-like syntax:

```text
{{secret:provider_api_key}}
{{secret:some-service.token}}
```

- A name starts with an ASCII letter and continues with letters, digits, `_`, `.`, or `-`; maximum 128 characters. Names are case-sensitive.
- Whitespace inside the braces is not allowed. A doubled opening brace escapes a literal: `{{{{secret:name}}}}` renders as the literal text `{{secret:name}}` after one substitution pass. Substitution is single-pass and never recursive: a credential value that itself looks like a placeholder is inserted literally.
- Any malformed or unclosed `{{secret:` sequence that is not an escape and any unresolved, unescaped valid placeholder after rendering blocks the apply with a validation error. An escaped literal is ordinary output text and is never rescanned for placeholders. Diagnostics name the key, never the value.
- In config block values, placeholders are substituted inside JSON string values before JSON serialization, so any valid UTF-8 value (including quotes and newlines) is escaped correctly. In context, agent, and UTF-8 text skill files, placeholders are replaced literally. Binary files are not scanned or templated.
- A credential may be absent at authoring time. Items can be saved with unresolved references; the UI marks them. Apply requires every reference in the active desired state to resolve.

### 7.2 Scopes and resolution

Credentials have a name and a value at either scope:

- **Global**: available to every project.
- **Per-project override**: belongs to one project ID and takes precedence over global for that project.

Resolution order is project override, then global. There are no secret values inside library items, profiles, Current, or access metadata.

Updating or deleting a credential is recorded as a revision event with only the name, scope, and action. It triggers auto-apply for projects whose Current references that name and have auto-apply enabled. A delete that leaves an active reference unresolved makes the next apply blocked; the delete itself is allowed after warning, with usage shown.

### 7.3 Vault at rest

- The host generates a 32-byte random master key into `.secrets/master.key` with mode `0600`. Compose supplies it only as a read-only Docker secret.
- The vault is an authenticated-encryption store inside `/data`. Each secret value has a unique nonce and is tamper-evident. Credential names and non-secret metadata may be stored in plaintext; values must never be stored in plaintext, reversibly encoded, or placed in logs.
- The application auto-unlocks when the key is available and valid. There is no per-session passphrase and no account system. If the key is missing, unreadable, or a ciphertext fails authentication, the vault is **unavailable**: the app starts, reports the problem without details that aid forgery, non-secret features remain usable, and any apply needing a credential is blocked. When the vault is healthy only because no ciphertext exists, it is available.
- Changing or rotating the master key is not required in version 1. Losing the key makes stored credential values unrecoverable; replacing the key requires clearing/resetting vault entries. This limitation and backup guidance are documented.

### 7.4 Write-only API and redaction boundary

Credential values are write-only:

- Create/replace accepts a value over the local API/UI. Responses, list endpoints, usage endpoints, and errors never contain the value. There is no reveal or download endpoint.
- UI inputs for values use password-style fields, are cleared after submit, and are never written to browser storage.
- Values must not appear in database rows other than the vault ciphertext, blobs, revision payloads, apply snapshots, diffs, logs, error details, crash messages, or operation history. Staging/live files are the only plaintext outputs.
- Snapshot filenames/hashes are allowed. Applied file hashes are irreversible and may be stored. A diff/compile preview is computed from logical content with placeholders and never includes a resolved value, not even its length.
- Revisions store unresolved templates that contain the placeholder tokens. Pre-existing and drift backups that may contain raw secrets are encrypted with the master key and stored as opaque blobs; only the restore path on the server may decrypt them directly into a target.
- Export and backup of `/data` excludes the master key. Restoring `/data` without the original key preserves non-secret state but makes encrypted vault entries and encrypted backups unrecoverable.

---

## 8. History, snapshots, and rollback

### 8.1 Revisions and content store

- Logical mutations append revisions: item creation/version/archive, profile create/update/archive, Current selection/pin/auto-apply changes, credential metadata changes, successful applies, and restores. Failed operations are kept separately in an operation log with status and non-secret diagnostics.
- Each revision has a monotonically increasing sequence, timestamp, kind, optional project/item/profile/credential identifiers, parent, and an optional `restoredFrom` pointer. Restores never mutate or delete prior revisions.
- Every item version is immutable and content-addressed in `/data`. Revisions reference content hashes; they do not duplicate secret values. Apply snapshots also reference unresolved templates and include `resolvedItemVersions` and the applied file manifest.
- Credential set/delete revisions record only name, scope, action, and whether a value exists. They never contain a value or a reversible form of it.
- Apply snapshots record: project ID, Current revision used, resolved item version IDs per category, applied relative paths with SHA-256 of written bytes and modes, secret-bearing flags, and the identifiers of any encrypted pre-image blobs. They do not include rendered file bodies for secret-bearing files.
- An apply snapshot can be rendered again later only by resolving its unresolved templates with the credentials that exist at that time.

### 8.2 Restore semantics

**Project restore.** Restoring a project from an earlier apply or Current revision creates a new Current in which every enabled item is pinned to the versions resolved at that point, then applies. It is one user action with two phases: validate the restored composition and target first, then set Current and run the normal apply. A preflight/credential/drift error leaves Current and live files unchanged. If an I/O failure happens after preflight, normal apply failure rules and recovery apply, and Current remains the restored selection so the user can retry.

- Restored Current remains pinned and therefore headless until the user chooses **Update to latest** or applies a profile.
- Current credential values are used on restore; historical credential values are not retained and cannot be restored. The UI states this. A now-missing credential blocks restoration.
- Only managed paths are touched; unmanaged paths in `.opencode/` are untouched.
- Project restore never changes the library, saved profiles, or another project.

**Item restore.** Restoring an older item version creates a new latest version with the old content. It does not delete newer versions. Projects with unpinned references see a pending update (and auto-apply if enabled); pinned references stay pinned. Every profile referencing the item follows the new latest version when next applied, because profile selection is by item ID.

**Profile restore.** Restoring an older profile revision creates a new profile revision with the old selection. It does not change any project's Current. A project that previously matched the old profile becomes headless when the saved profile no longer matches.

**Deletion.** Items and profiles are archived, not erased from history. Archiving an item is blocked while any saved profile or Current references it, including pinned references; the UI lists the references. Archiving a profile is always allowed and never alters a project. Archiving is terminal in version 1: archived objects cannot be unarchived, edited, restored, newly enabled, or applied. Their history remains visible. The UI confirms archival with that consequence stated.

### 8.3 Baseline and drift backups

Taking over an existing `opencode.json` and resolving drift can produce encrypted pre-image blobs. They exist for recovery and auditing. The UI may show that a backup was captured and its time/path, but version 1 does not expose their contents or include them in logical restore actions. They are protected according to [§7.4](#74-write-only-api-and-redaction-boundary).

### 8.4 Diffs and previews

Previews and diffs are derived from logical/unresolved state. They may show added, removed, or changed keys, context entries, files, and item versions, but any value that came from a credential placeholder is displayed as that placeholder. No rendered secret-bearing preview is produced.

---

## 9. Imports and uploads

### 9.1 Common rules

- Imports create a library item, or a new version of an existing item when the user chooses update. Imports never enable the item, modify a profile, or apply to a project.
- Every version stores provenance: `source` (`authored`, `upload`, `github`), original filename or URL, import timestamp, and for GitHub the resolved commit SHA, ref, and repository subpath. For uploads, store the sanitized original archive name and relative root, not a host path.
- Uploads and downloads are untrusted data. Archive extraction follows the skill-bundle validation rules and occurs in `/data/tmp` before any item becomes available. Zip-slip, symlink, duplicate-name, and decompression-limit attacks are rejected. Only ZIP is supported as an archive format in version 1; browsers may also submit a folder as a multipart tree.
- Imported content is never executed server-side. Services and Markdown files are handled as text; binaries are treated as opaque assets.
- Licenses included in an imported skill are preserved as files and shown as provenance information, not interpreted as permission.

### 9.2 GitHub import

- Version 1 supports **public GitHub repositories only**, importing either one skill bundle (a directory containing `SKILL.md`) or one agent Markdown file. Private repositories, GitHub Enterprise, arbitrary Git hosts, and Git submodules are out of scope.
- Input is a repository (`owner/repo`) or GitHub URL, optional ref (branch, tag, or commit), and optional repository-relative subpath. Defaults: default branch and repository root. The UI must show exactly what was discovered before the import is committed (files, metadata, resolved commit).
- The importer resolves the requested ref to a full commit SHA with the GitHub API and downloads that commit's archive or raw files. The stored provenance pins the resolved SHA. Branch movement never changes an existing library version; updates require a new explicit import that resolves again.
- Outbound requests go only to an allowlist of GitHub API/download hosts over HTTPS. Redirects are followed only if they remain on the allowlist. No user-supplied arbitrary URL or headers are sent. Requests have connect/read timeouts, bounded redirects, a maximum download size, and a file-count limit. Rate-limit and not-found errors are reported clearly.
- Archive processing uses the same sanitizer as uploads. Subpath names are validated as repository-relative paths. A repository that yields multiple candidate skills or agents requires the user to pick a subpath; ambiguous imports are never silently resolved.
- An update import creates a new item version with new provenance. It never rewrites the old version and never auto-enables the item.
- If network access is unavailable, all other features remain functional and the import attempt fails with a clear message.

---

## 10. User interface contract

The UI is a local desktop-first, responsive web application. It must feel like a purposeful developer tool: clear hierarchy, low visual noise, predictable controls, visible state, and no dead ends. Colors may not be the sole carrier of meaning. All interactive controls are keyboard reachable, have accessible names, and receive visible focus. Dialogs trap focus and close with Escape. Destructive/overwrite actions name what they will affect.

### 10.1 Shell and navigation

- A persistent top bar contains the app identity, project switcher, and navigation to **Library**, **Secrets**, and **Access & Help**. The selected project and tab are reflected in the URL so refresh/deep links work.
- The project switcher lists manifest projects with availability badges. With no projects it shows a setup panel naming `make add-project ...` and `make restart`.
- A global status area shows vault availability, target availability, and pending/blocked indicators. It never shows credential values.
- Visual states distinguish loading, empty, ready, pending, applying, applied, blocked, drifted, and unavailable without relying on animation alone.

### 10.2 Library

- The Library page lists all non-archived items by category, with search/filter, enabled-reference count, an "unattached" indication when no profile or Current uses the item, latest-version info, and a provenance badge.
- Actions: create authored item, upload, import from GitHub, edit (new version), view files/history, archive when unreferenced, open version history.
- Config block editor: name, root key, and JSON value editor with live syntax validation, placeholder highlighting, and a clear preview of the resulting top-level entry. It forbids `instructions`.
- Context editor: Markdown text area, placeholder highlighting, save/discard semantics. It does not need a rich-text editor.
- Agent editor: Markdown/frontmatter text editing with server validation errors mapped to the file and a metadata summary.
- Skill editor/viewer: bundle metadata, provenance, file tree, safe text-file viewer/editor, binary asset indicator/download, adding/replacing/removing files through the same validated upload path. The app never shows an execute action.
- Item edits are drafts until Save; Save creates a version and reports which projects have a pending update. Discard changes leaves no revision.

### 10.3 Project workspace

- The project page has tabs for **Current** and every saved profile, with Current first, then a New Profile action. Tab switches do not lose an open editor confirmation state without warning.
- Each tab shows four category sections: Config, Context, Skills, Agents. Each section shows Active and Inactive groups, counts, and a search/filter. Empty states explain how to add an item. An item card shows name, concise description/key, badges for pinned/outdated/conflict/secret references/unavailable, and an accessible toggle with text state.
- In **Current**, toggles update project state immediately. The tab displays whether it matches a profile or is **Headless**, plus a "Save as profile" action. Pinned cards show the version and an Update to latest action.
- In a **profile tab**, toggles save the template immediately. A persistent inline note says projects are not changed until the profile is applied. The primary action is **Apply to project**, with a replacement confirmation when Current differs/headless. Profile management (rename, duplicate, archive, restore, create) is available from the tab/menu; deleting is archive only.
- The bottom apply bar is visible in the project workspace:
  - on Current: apply status, **Apply** button, and **Auto-apply** switch;
  - on a profile tab: the primary action is **Apply profile to project**; the project's auto-apply switch may be displayed as project status but is not presented as applying profile edits;
  - status text uses: Applied — up to date; Changes pending; Applying; Auto-apply on; Blocked; External changes detected; Target unavailable; Recovery required.
- Apply is disabled when no apply is possible, with the reason visible. Compile conflicts are shown before or when pressing Apply, naming all conflicting blocks/root keys. Missing credentials are listed by name. Blocked states link to the relevant editor or Secret page.
- After success, the UI confirms files were applied to disk and tells the user to reload/restart OpenCode to pick them up. It never says an already-running session has changed.
- Turning auto-apply on while pending changes exist immediately attempts the apply and reports the result.

### 10.4 Secrets

- A Secrets page lists credential names, scopes (global and per-project overrides), last-updated time, and usage by items/projects. It supports add, replace value, and delete with confirmation; values are write-only and never shown after submission.
- Missing/used references are visible. Vault unavailable/locked state is prominent and explains how to fix the host key without printing secrets.
- Project-scoped overrides can be managed from this page or from the selected project's context. Global entries are clearly distinguished.

### 10.5 History, rollback, and drift

- The project History view is a chronological, append-only list of successful applies, meaningful Current changes, profile applications, restores, and failed attempts with non-secret diagnostics. Each entry shows time, kind, trigger (manual/auto), and summary.
- The user can inspect a restoreable snapshot: resolved item versions by category, changed managed paths, and logical diff with placeholders. Restore is available for prior applied/Current revisions as defined in §8.2 and shows a confirmation explaining pinning and current-secret resolution.
- Drift is a prominent project state. The resolution dialog names affected managed paths and offers the actions in §6.7. Overwrite confirmation explains that an encrypted pre-image will be captured.
- Item and profile history drawers/tabs list versions/revisions and offer restore with confirmation. Restore results create visible new entries and never remove older ones.
- Apply and restore progress/failure must recover the UI to a truthful state after a refresh or API error.

### 10.6 Access & Help and onboarding

- Read-only page showing current projects/targets, data and manifest roles, restart-required guidance, and the exact `make add-project`, `make remove-project`, `make restart`, and `make authorized` commands. The app cannot initiate these actions.
- Concise help for: where files are written, full replacement of `opencode.json`, auto-apply vs profile application, headless state, pinning/rollback and current secrets, OpenCode reload requirement, and key backup/loss consequences.
- Empty states for first run, no items, no credentials, no history, unavailable target/vault, and failed GitHub import. Error text must say what happened and what the user can do next.

---

## 11. API, validation, and reliability

- The server exposes a versioned JSON API under `/api` plus static SPA assets. Shared request/response schemas are the single source for server validation and typed client calls; malformed requests fail with stable error codes and field-level details.
- Resource reads include a revision/ETag-like token. Mutations that edit existing logical state send the expected token and fail with `409 stale_state` if another action changed it, so silent lost updates are impossible. Apply and restore requests carry an idempotency key so retries do not create duplicate revisions/applies.
- Error responses have a stable shape (`code`, `message`, non-secret `details`, `requestId`) and never include stack traces, file contents, credential values, or host paths outside the manifest. Suggested codes include `validation_failed`, `config_conflict`, `secret_missing`, `vault_unavailable`, `drift_detected`, `unmanaged_collision`, `target_unavailable`, `recovery_required`, `stale_state`, and `import_failed`.
- List endpoints are paginated or bounded where collections can grow (history, versions, operation log, library search). Uploads use streaming limits. Read endpoints used by tabs return enough data to render without N+1 request storms.
- State-changing storage operations use transactions for logical data. The apply layer uses durable intents and the journal from §6.5. Blob writes are content-addressed: write temp, fsync, rename, verify; identical content is stored once.
- Logging is structured and redacted. Operations record actor `local`, action, target IDs, outcome, duration, and revision/apply IDs. Credential endpoints never log bodies. A secret sentinel test must prove absence from every log, revision, error, and API response.
- Startup runs migrations (with a backup of the database file before destructive migrations, if any), acquires the single-instance lock, validates the runtime manifest, recovers journals, and reconciles projects. A failure for one project does not crash the whole app; global storage/key failure degrades affected features with clear status.

---

## 12. Implementation baseline and quality gates

The following is the chosen baseline for implementation. Libraries may be substituted only if all behavior and security requirements remain satisfied and the change is recorded in `progress.md`.

- **Language/runtime:** TypeScript in strict mode on Node.js LTS; single repository with `server`, `web`, and shared schema packages. A single multi-stage container serves the built SPA and API.
- **Server:** Fastify (or equivalent maintained Node HTTP framework), shared schema validation, SQLite in WAL mode for logical/transactional metadata, immutable content-addressed blobs on disk for item files and backups. The SQLite database and blobs live under `/data`.
- **Frontend:** React with a typed API client generated from or checked against the shared schemas; a consistent component system and CSS variables for light/dark preference. No component that executes imported content.
- **Host tooling:** Python 3.11+ standard-library CLI invoked by the Makefile, with unit tests. It owns `access.json` and generation of Compose/runtime manifest. Generated Compose uses exact, explicit mounts; no wildcard host paths.
- **Testing:** unit and integration tests for domain, compiler, resolver, revisions, vault, materializer, access tool, and API; real filesystem tests for apply/recovery/rollback; Playwright browser tests for critical UI flows; container-level tests for mounts and startup. Compiler, secret resolver, journal/recovery, and access generator require at least 90% branch coverage and explicit adversarial cases.
- **Quality gates:** typecheck, lint, unit/integration tests, browser tests, production build, and Compose smoke test. No TypeScript `any` escape hatches in domain code, no skipped acceptance tests without a recorded blocker, no dead UI controls, no placeholder-only implementations, and no TODOs in completed features.

The implementation must include a `README.md` and operator notes covering prerequisites, first run, project add/remove/recreate, where files live, what is and is not managed, key backup/loss, data backup behavior, OpenCode reload semantics, security limitations, and recovery from blocked states.

---

## 13. Decisions and non-goals

### 13.1 Defaults chosen during planning

| ID | Decision |
| --- | --- |
| D-01 | Live configuration is project-scoped. Version 1 has no global-mode target. |
| D-02 | A project authorizes exactly one directory: `<project>/.opencode`, mounted read-write. Unmanaged entries in it remain untouched. |
| D-03 | Profiles are global saved templates; each project has an independent Current selection. A headless selection exists without being saved to a profile. |
| D-04 | Applying a profile is explicit and applies immediately. Editing a profile or library item never silently mutates a different project's applied files. |
| D-05 | Apply is manual by default. Auto-apply is a persisted per-project switch and applies only changes affecting that project. |
| D-06 | Config blocks contribute one root-level key/value each. Full replacement, no base config, no deep merge; key conflicts block apply. `instructions` is reserved for context wiring. |
| D-07 | Existing `.opencode/opencode.json` requires explicit takeover; collisions with other unmanaged paths block apply. No automatic adoption of host files. |
| D-08 | Credential placeholders use `{{secret:name}}`; credentials are global with optional per-project overrides; values are write-only; the host-generated master key auto-unlocks the vault. |
| D-09 | Public GitHub imports only in version 1; imports are pinned to a commit and never auto-update. ZIP/folder uploads are supported. |
| D-10 | Rollback covers projects, items, and profiles through append-only revisions. Project rollback pins item versions and uses current credential values. Baseline/drift pre-images are encrypted safety backups, not logical restore points. |
| D-11 | Host authorization changes use Makefile commands and do not recreate the container automatically. `make restart` recreates it. `make authorized` reports desired vs actual mounts. |
| D-12 | The application never runs or controls OpenCode. Reload/restart guidance is informational only. |
| D-13 | The public project name is Changent. The entire original repository — application, scripts, documentation, examples, and website — is MIT licensed. |
| D-14 | The copied legacy Next.js project in `web/` is fully replaced. Only its general Next.js dev/prod Docker structure is retained; its code, dependencies, assets, styles, content, env, and network setup are discarded. The site is separate from the app and links to GitHub and a release download. |

### 13.2 Non-goals for version 1

- Running OpenCode, starting sessions, switching the active agent in a session, or detecting/reloading OpenCode processes.
- Managing built-in agents/skills, global OpenCode config, root `AGENTS.md`, or arbitrary config files outside the managed project paths.
- Merging with a pre-existing generated config or editing JSONC/comments in place.
- Reading, executing, or security-scanning imported scripts; providing a package registry or runtime dependency installation.
- Private GitHub repositories, GitLab, generic Git/URL imports, submodules, or background update tracking.
- Multi-user accounts, remote access, RBAC, team sharing, or a hosted service.
- Secret reveal/download, historical secret-value rollback, master-key rotation UI, or hardware-backed key storage.
- Multi-container horizontal scaling or concurrent app instances on one data directory.
- Restoring unmanaged project files or taking whole-project filesystem snapshots.

---

## 14. Promotional website, documentation, and open-source release

The website is the final product-facing deliverable, built after the application itself is feature-complete and verified. It presents Changent as a free, open-source, local-first tool, explains what it is for, and gives visitors a working path to download it, inspect the source, read the documentation, and try real examples.

The website is a separate static/content site. It is not the running control panel, does not call or expose the application API, has no database, and is never mounted into the application container. Nothing in this section changes the access boundary in §4.

### 14.1 Identity, license, and public links

- The public name is **Changent**. The canonical source and issue tracker is **<https://github.com/tellscode/changent>**.
- The repository root MUST contain the standard MIT license text in `LICENSE`, with copyright held by “Changent contributors” for 2026. The MIT license applies to all original source code, scripts, documentation, examples, and website content in the repository. Third-party dependencies and imported user content remain under their own terms; any required third-party notices are preserved without relicensing copied code or assets.
- Package manifests declare `license: MIT`. The README, website footer, and an open-source callout on the landing page state the license clearly and link to the license text. The MIT grant is presented as a benefit (“free and open source, use it, change it, share it”), not hidden in a footer-only link.
- The repository README is a strong public entry point: short description, real screenshots or a visual, feature overview, quickstart, links to the website, documentation, examples, releases, contributing/issues, security/limitations, and license. Internal implementation notes may be linked, but the first screen must read as a product README rather than an internal planning document.
- The public GitHub link is used consistently in the header, hero, open-source section, and footer. The site invites visitors to star, report issues, and contribute without fake counters, fake testimonials, or claims of adoption.
- All copied content in `web/` is replaced. Legacy code, styles, text, images, icons, fonts, env values, dependencies, and branding from the previous project MUST NOT remain in the site or its lockfile.

### 14.2 Website routes and content

The site is built with a current supported Next.js and React, using TypeScript in strict mode. It may use the App Router and static rendering; content is stored in the repository (typed data modules, Markdown/MDX, or similar), not fetched from a third-party CMS.

Required routes and content:

- **`/` — landing page.** Product name and one-sentence purpose; primary **Download** action; secondary **View on GitHub** action; a visual of the real application; the problem it solves for people running multiple OpenCode projects; feature sections; a short “how it works” sequence; security/local-first section; open-source/MIT section; docs/examples highlights; final call to action; footer with Docs, Examples, GitHub, Download, and MIT license links.
- **`/docs` and nested documentation pages.** At minimum:
  - Getting started and prerequisites;
  - Install/download and first run;
  - Adding a project, restarting, and reading `make authorized`;
  - Config blocks, context documents, custom agents, and custom skills;
  - Creating/editing profiles, applying a profile, Current, headless state, pins, manual apply, and auto-apply;
  - Credential placeholders, the credential manager, project overrides, and key backup/loss;
  - Uploading skills and importing skills/agents from GitHub;
  - History, snapshots, project rollback, item/profile restore, and drift resolution;
  - Security model and what is mounted;
  - Where data lives, backup behavior, troubleshooting, and documented limitations;
  - FAQ and license/contributing entry points.
- **`/examples`.** Copyable, accurate examples showing a root-level provider config block, a context document wired through `instructions`, a custom agent, a skill bundle/import, secret references, and a typical project/profile/apply workflow with the real host commands.
- **Open-source/license presentation.** MIT badge or callout, link to `LICENSE` on GitHub, and clear wording that the project is free and open source.
- **Not-found route and basic SEO routes.** Branded 404; `robots.txt`; sitemap; canonical/meta descriptions; Open Graph and social preview images rendered from local assets.

Content requirements:

- Every claim must describe shipped behavior from this specification. Do not advertise hosted sync, global-mode management, built-in agent management, secret reveal, automatic GitHub updates, or runtime control of OpenCode.
- Use exact product terms (Current, Headless, Profile, Apply, Auto-apply, Config, Context, Skills, Agents, MIT) and exact host commands. Explain that applies update files and OpenCode must reload/restart; the site must never imply the app runs sessions.
- Show how multiple projects can run alongside each other with independent configurations, and why project-scoped `.opencode/` files are preferred over a shared global setup.
- Visuals must come from the actual delivered application using non-secret fixture content, or be honest diagrams/illustrations. Do not fabricate a product interface. Screenshots need meaningful alt text and must not contain real credentials or host paths.

### 14.3 Visual direction and promotion

- Give Changent a distinct, memorable, new visual identity across the site: wordmark/logo, typography, color system, layout, illustration/diagram style, social image, favicon, and motion. None of the old project's visual assets or styles may be reused.
- The landing page must make the product understandable to a developer within the first viewport and the first scroll: what it is, who it is for, what problem it solves, and what to click next. It must feel like a polished open-source product site, not a generic template, documentation dump, or wall of badges.
- Make the relationship between Changent and OpenCode clear. Do not claim official affiliation with OpenCode; use wording such as “for OpenCode.”
- Prominently promote the open-source nature: MIT license, public GitHub repository, issues/contributions, and download. Both Download and GitHub actions are visible without scrolling on desktop and near the top on mobile.
- Support light/dark preference, reduced motion, keyboard operation, responsive layouts from narrow mobile through wide desktop, visible focus, semantic headings/landmarks, and sufficient contrast. Site typography and code blocks must remain readable at 200% zoom. Animations must be subtle and optional.
- Use local fonts and assets; no external CDN, third-party trackers, ad pixels, or analytics in version 1. No hidden data collection.

### 14.4 Docker and source structure

The copied `web/` directory currently follows a Next.js + Docker Compose starter layout. Its **general container structure is the pattern to keep; its contents are not**. The implementation MUST preserve the structure below while replacing everything inside it:

```text
web/
  docker-compose.dev.yml          # development with source mounts
  docker-compose.prod.yml         # production runtime
  next-app/
    dev.Dockerfile
    prod.Dockerfile               # multi-stage + Next standalone output
    next.config.*                 # standalone output and security headers
    package.json / lockfile
    src/ ...
    public/ ...
  .dockerignore
  README.md                       # website-specific dev/build instructions
  .env.example                    # public site config only
```

- Remove or replace the legacy `docker-compose*.yml`, Dockerfiles, `.env`, `.dockerignore`, README, Next.js source, styles, public assets, package.json, and lockfile. It is acceptable and expected to drop the redundant `prod-without-multistage` variant. The retained structure is a dev/prod Compose pair plus dev and multi-stage prod Dockerfiles, with the Next.js standalone output copied into a small non-root production image.
- Development mode mounts source for hot reload and runs the dev server. Production mode has no source bind mounts, installs from the committed lockfile, builds in a builder stage, copies only the standalone server/static/public assets into the runner, runs as a non-root user, and starts `node server.js` or the framework-equivalent standalone command.
- Both Compose files use a distinct site service/container name, no obsolete top-level `version`, no pre-created external network such as `my_network`, no legacy `ENV_VARIABLE`/`NEXT_PUBLIC_ENV_VARIABLE` values, and no secrets. They use their own default network and publish only loopback by default (`127.0.0.1:${WEB_PORT:-3001}:3000` or equivalent) so the site does not collide with the application's port. Health checks and sensible restart policies are included.
- The site never mounts `/data`, `.secrets`, host projects, the application's Compose file, or the Docker socket. Public configuration is limited to build-time/runtime `NEXT_PUBLIC_*` values and documented defaults such as the canonical site URL, GitHub URL, and download URL. The site must build and run with only these defaults.
- Header/CSP security rules permit only locally served assets and the explicit external GitHub/download links needed for navigation. No secrets, keys, source maps containing private information, or development tooling are included in the production image.
- Root Makefile convenience targets MAY include `make site-dev`, `make site-build`, `make site-up`, `make site-down`, and `make site-test`, delegating to these Compose files. They operate only on the site, never start/stop/recreate the application, and never change authorization. Application commands in §5.2 remain unchanged.

### 14.5 Download link, release packaging, and GitHub promotion

- The website's primary **Download** action targets the stable URL **`https://github.com/tellscode/changent/releases/latest`** (configurable via a single public site setting, defaulting to that URL). The **View on GitHub** action targets **`https://github.com/tellscode/changent`**.
- The repository provides a reproducible release packaging command and a tag-triggered GitHub Actions workflow that runs the quality gates and attaches a source release archive plus SHA-256 checksum to a GitHub Release. The archive is built from an explicit allowlist of application source, Makefile, lockfiles, docs, website, LICENSE, and README, and excludes `.git`, `data/`, `.secrets/`, runtime/generated files, dependencies, build caches, and target artifacts. Archive tests verify required files are present and secret/runtime artifacts are absent.
- Publishing a tag and GitHub Release is a maintainer action requiring repository credentials. Implementation prepares and documents the workflow and performs a local dry run; it MUST NOT push, tag, or publish to the real repository. The site and docs link to the latest release once published; until then the workflow and release checklist define exactly what the maintainer must publish.
- Documentation explains that the download is the source release, prerequisites, and the fact that the application is run locally with Docker rather than as a hosted service. Do not present the download as a binary installer or hosted trial.

### 14.6 Site verification and release gates

- The site has its own lint, strict typecheck, unit/build checks, Playwright tests on desktop and mobile viewports, and Docker dev/production smoke tests. The production container serves the landing page, docs, examples, static assets, and 404 with the configured headers.
- Tests verify every internal link and anchor route, docs previous/next navigation, example copy controls, theme and reduced-motion behavior, responsive overflow, accessible names/focus, and automated accessibility checks without critical/serious violations. External calls to action use the exact GitHub and release URLs above. Metadata, social image, sitemap, robots, favicon, and canonical URL generation are checked.
- Automated checks and a content audit prove that legacy dependencies, names, assets, env values, and marketing text from the copied project are gone, that the site makes no unsupported product claims, and that documented commands and example snippets match the actual Makefile/configuration used by the tested application.
- Site checks scan built output and images for secret sentinels, accidental host paths, and unresolved placeholder URLs. No certificate, credential, or runtime data is copied into `web/` or its image.

---

## 15. Traceability and completion

- [`features.json`](./features.json) is the complete, dependency-ordered work breakdown. Each feature cites this specification and carries concrete acceptance and verification requirements. Its `status` is the authoritative progress field.
- [`progress.md`](./progress.md) records current focus, completed work with verification evidence, decisions, blockers, and dated verification commands.
- [`PROMPT.md`](./PROMPT.md) defines the implementation workflow and completion conditions.
- A feature is complete only when all of its acceptance criteria are met, its verification commands pass on the current tree, its evidence is in `progress.md`, and its status is `done` in `features.json`.
- The project is complete only when every feature is `done`, the final audit feature has independently rerun the full application and website quality gates, container-level checks, link/accessibility audits, and release dry run, and no blocked/unverified acceptance criterion remains.
