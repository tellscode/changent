export interface DocBlock {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
  code?: { label?: string; language?: string; content: string };
}
export interface DocPage {
  slug: string;
  title: string;
  description: string;
  blocks: DocBlock[];
}

export const docsPages: DocPage[] = [
  {
    slug: 'getting-started',
    title: 'Getting started & prerequisites',
    description: 'What Changent is, what it manages, and the host prerequisites for running it locally with Docker.',
    blocks: [
      {
        paragraphs: [
          'Changent is a local-only web control panel for project-scoped OpenCode custom configuration. It curates reusable config blocks, context documents, custom skills, and custom agents in a library, composes them into saved profiles or independent per-project Current selections, and writes the result predictably to each authorized project’s .opencode/ directory.',
          'Changent changes configuration files only. It does not run OpenCode, start sessions, or switch an agent in a running session. Applying writes files to disk; OpenCode must be restarted or reloaded (or start a new session) to pick up changes.',
        ],
      },
      {
        heading: 'Host prerequisites',
        bullets: [
          'Linux or Docker Desktop with Linux containers',
          'GNU Make and Docker Engine with Compose v2',
          'Python 3.11+ for the bundled stdlib-only host access tool',
          'Node.js 22 LTS only for local development and tests; the container is self-contained',
        ],
      },
      {
        heading: 'Local-only by design',
        paragraphs: [
          'The application has no accounts and is published on loopback only (127.0.0.1:3000 by default). It is not designed for LAN or Internet exposure. Containers receive only the application data volume, a read-only runtime manifest, a read-only master-key secret, and each authorized project’s .opencode target directory.',
        ],
      },
    ],
  },
  {
    slug: 'install-and-first-run',
    title: 'Install/download and first run',
    description: 'Download the source release, initialize the workspace, and understand first-run behavior with no projects.',
    blocks: [
      {
        paragraphs: [
          'The download is a local source release, not a binary installer or hosted trial. Download it from the GitHub latest release, unpack it, and run it locally with Docker.',
          'With no projects authorized, the app still starts and shows onboarding with the exact host commands needed to authorize a project and recreate the container.',
        ],
      },
      {
        code: {
          label: 'Initialize the workspace',
          language: 'bash',
          content: 'make init\nmake start\nmake status',
        },
      },
      {
        heading: 'What make init creates',
        bullets: [
          'data/ and data/tmp/ for application state and temporary uploads',
          'access.json with an empty projects list if absent',
          '.secrets/master.key containing 32 random bytes at mode 0600; an existing key is never overwritten',
          'generated/runtime-access.json and docker-compose.yaml from the manifest',
        ],
      },
      {
        heading: 'First project',
        paragraphs: ['Add an absolute host project path, then recreate the container so the new mount takes effect.'],
        code: {
          language: 'bash',
          content: 'make add-project NAME=my-project PATH=/absolute/path/to/project\nmake restart\nmake authorized',
        },
      },
    ],
  },
  {
    slug: 'projects-and-access',
    title: 'Adding projects, restarting, and make authorized',
    description: 'Host-owned authorization, mount generation, recreation requirements, and truthful mount verification.',
    blocks: [
      {
        paragraphs: [
          'The host file access.json is the single source of truth for authorized projects. Only the Makefile and tools/access change it; the application UI is read-only about authorization. Every project gets a generated UUID, a unique lower-case slug, and a mounted target at /targets/<project-id>/.opencode.',
        ],
      },
      {
        heading: 'Host commands',
        code: {
          language: 'bash',
          content:
            'make add-project NAME=my-project PATH=/absolute/path/to/project\nmake restart\nmake authorized\nmake remove-project NAME=my-project\nmake remove-project ID=<project-uuid>',
        },
      },
      {
        bullets: [
          'add-project validates absolute normalized paths, rejects duplicate slugs/IDs/paths and symlinked or non-directory .opencode, creates .opencode only when absent, never modifies existing contents, and never starts or recreates a container.',
          'Authorization changes update access.json, docker-compose.yaml, and the runtime manifest atomically and print make restart. The container must be recreated; docker compose restart does not apply mount changes.',
          'remove-project revokes authorization without deleting host files or application history. Re-adding a removed path creates a new project ID.',
          'make authorized prints /data (read-write), /app/config/access.json (read-only), /run/secrets/app_master_key (read-only), and every project target, compares desired mounts against the running container, and reports in sync, restart required, or not running without printing key material or credential values.',
        ],
      },
    ],
  },
  {
    slug: 'config-context-agents-skills',
    title: 'Config blocks, context documents, agents, and skills',
    description: 'The four library item categories, their validation rules, and how they materialize into .opencode files.',
    blocks: [
      {
        heading: 'Config blocks',
        bullets: [
          'Each config block has a display name, an immutable slug, one root-level key, and one JSON value.',
          'Keys are non-empty UTF-8 strings of at most 128 characters without control characters; instructions is reserved for context wiring.',
          'The value may be any JSON value, including strings with {{secret:name}} placeholders. Multiple blocks may share a key in the library, but enabling them together blocks apply and names every conflicting block; there is no deep merge or last-wins rule.',
          'Root keys are case-sensitive and serialized in lexicographic order in generated opencode.json.',
        ],
      },
      {
        heading: 'Context documents',
        bullets: [
          'A context item is one UTF-8 Markdown document, compiled to .opencode/context/<slug>.md with placeholders resolved only during apply.',
          'Active context documents populate the generated instructions array with sorted project-relative paths .opencode/context/<slug>.md; the array is omitted when no context document is active.',
          'instructions cannot be supplied by a config block.',
        ],
      },
      {
        heading: 'Custom agents',
        bullets: [
          'An agent is one Markdown file with YAML frontmatter, materialized as .opencode/agents/<slug>.md.',
          'Validation is pinned to OpenCode 1.19.6: a non-empty description is required, optional mode is primary, subagent, or all, and reserved built-in agent names are rejected.',
          'The whole file is editable; frontmatter errors block save.',
        ],
      },
      {
        heading: 'Skills',
        bullets: [
          'A skill is a directory bundle whose root contains SKILL.md with valid YAML frontmatter including name and description; other regular files and subdirectories are preserved.',
          'Uploads are limited to 1,000 files, depth 10, 10 MiB per file, and 25 MiB per bundle. Symlinks, hard links, device/FIFO entries, absolute or .. paths, and duplicates are rejected before any item is created.',
          'Binary files are copied byte-for-byte and never templated; executable bits on safe regular files are preserved (0755); imported scripts are never executed or vetted.',
        ],
      },
      {
        heading: 'Generated opencode.json',
        paragraphs: [
          'Changent uses full replacement for its generated opencode.json; nothing from the previous generated file survives unless it is in the new desired state. It is written when at least one config block or context document is active or the config path was already managed; otherwise a managed empty project rewrites it as {} plus a newline.',
        ],
      },
    ],
  },
  {
    slug: 'profiles-current-apply',
    title: 'Profiles, Current, headless state, pins, and apply/auto-apply',
    description: 'How reusable profiles relate to independent project Current selections and guarded apply behavior.',
    blocks: [
      {
        paragraphs: [
          'Library items are global immutable versions. Profiles are global saved templates; each project has an independent Current selection. Editing a profile or library item never silently mutates another project’s applied files.',
        ],
      },
      {
        bullets: [
          'Every project tab has Config, Context, Skills, and Agents sections split into Active and Inactive groups. Toggling in Current updates that project immediately; toggling in a profile updates the saved template immediately.',
          'A project Current that matches no saved profile is shown as Headless. Matching compares enabled item IDs and the absence of pinned references; content-version differences do not break a match.',
          'Apply profile to project validates first, replaces Current with the profile’s latest-version item IDs (removing pins), and applies immediately even when auto-apply is off. A differing or headless Current requires confirmation.',
          'Save Current as profile creates a new named profile and never overwrites an existing one.',
        ],
      },
      {
        heading: 'Pinning and pending updates',
        paragraphs: [
          'A library edit creates a new latest version; unpinned Current references become pending updates, while pinned references do not change. Pinned cards offer Update to latest, which removes the pin and treats it as a Current change.',
        ],
      },
      {
        heading: 'Manual and auto-apply',
        bullets: [
          'Apply is manual by default. Apply is disabled when no apply is possible, with the reason visible.',
          'Auto-apply is a persisted per-project switch. It triggers when Current changes, when an unpinned item used by Current gets a new version, when a referenced credential changes, or when auto-apply is switched on with pending work.',
          'Auto-apply is evaluated per affected project and pauses on external drift; a failure in one project never blocks another.',
          'After success, Changent confirms files were applied to disk and tells you to restart or reload OpenCode (or start a new session). It never claims a running session was reloaded or switched.',
        ],
      },
    ],
  },
  {
    slug: 'secrets',
    title: 'Credential placeholders, vault, overrides, and key handling',
    description: 'Write-only credentials, placeholder syntax, per-project overrides, encrypted vault behavior, and backup consequences.',
    blocks: [
      {
        paragraphs: [
          'Credential values are write-only and encrypted at rest. Reference them from config values, context, agent, or UTF-8 skill text with {{secret:name}}. A name starts with a letter and continues with letters, digits, _, ., or -, up to 128 characters. Escape a literal with {{{{secret:name}}}}.',
        ],
      },
      {
        heading: 'Resolution rules',
        bullets: [
          'Resolution order is project override, then global. There are no secret values in library items, profiles, Current, or access metadata.',
          'Substitution is single-pass and non-recursive. Values with quotes or newlines are escaped structurally in JSON strings; a value that looks like a placeholder is inserted literally.',
          'Malformed or unclosed placeholders and unresolved credentials block apply; diagnostics name the key and never the value. Binary files are not scanned.',
          'Values never appear in API responses, logs, errors, previews, diffs, revisions, snapshots, URLs, or browser storage. UI inputs use password-style fields and clear after submit.',
        ],
      },
      {
        heading: 'Vault and master key',
        paragraphs: [
          'The host generates a 32-byte random master key at .secrets/master.key (mode 0600), mounted only as a read-only Docker secret at /run/secrets/app_master_key. Each value uses authenticated encryption with a unique nonce. Missing, unreadable, or tampered key material makes the vault unavailable: the app starts, non-secret features remain usable, and applies needing credentials are blocked.',
          'Back up .secrets/master.key separately from data/. Losing the key makes stored credential values and encrypted baseline/drift pre-images unrecoverable. Restoring data/ without the original key keeps only non-secret state; replacing the key requires clearing/resetting vault entries.',
        ],
      },
    ],
  },
  {
    slug: 'uploads-and-github-imports',
    title: 'Uploading skills and importing from public GitHub',
    description: 'Safe ZIP/folder skill uploads, pinned public GitHub skill/agent imports, previews, updates, and limits.',
    blocks: [
      {
        heading: 'Skill uploads',
        bullets: [
          'Upload a ZIP archive or a folder whose root (or single top-level folder) contains SKILL.md with valid name and description frontmatter.',
          'Uploads stream into unique owner-only quarantine directories under /data/tmp, never write outside them, and clean up on success or failure.',
          'Validation rejects zip-slip paths, symlinks, hard links, special files, duplicates, more than 1,000 files, depth beyond 10, files over 10 MiB, and bundles over 25 MiB.',
          'Text files can be viewed/edited, added, or removed as new immutable versions; binaries are opaque downloads; no execute action exists.',
        ],
      },
      {
        heading: 'Public GitHub imports',
        bullets: [
          'Version 1 imports one skill bundle directory or one agent Markdown file from public GitHub repositories only. Private repositories, GitHub Enterprise, arbitrary Git hosts, and submodules are out of scope.',
          'Input is owner/repo or https://github.com/owner/repo plus optional ref and repository-relative subpath. Changent resolves the ref to a full commit SHA and pins that SHA in provenance.',
          'Preview shows the resolved commit, candidates, metadata, and discovered files before commit. Ambiguous repositories with multiple candidates require an explicit subpath.',
          'Requests go only to allowlisted GitHub HTTPS hosts across bounded redirects with timeouts, download-size and file-count limits. Rate limits, missing refs, private repositories, and offline failures show clear non-secret errors.',
          'Imports never enable items or change profiles/projects. Updates create a new immutable item version with new provenance; branch movement never changes existing versions automatically.',
        ],
      },
      {
        code: {
          label: 'Public repository formats',
          language: 'text',
          content:
            'https://github.com/owner/repo\nhttps://github.com/owner/repo/tree/main is not parsed as a repo URL; pass ref/subpath separately\nskill bundle: directory containing SKILL.md\nagent: Markdown file with YAML frontmatter (description required)',
        },
      },
    ],
  },
  {
    slug: 'history-rollback-drift',
    title: 'History, snapshots, rollback, restore, and drift',
    description: 'Append-only history, project rollback with pinned versions, item/profile restore, and guarded drift resolution.',
    blocks: [
      {
        paragraphs: [
          'Every committed logical change and successful apply appends a revision. History is append-only and paginated; restoring creates a new revision and never rewrites or deletes earlier ones. Failed attempts are kept in an operation log with non-secret diagnostics.',
        ],
      },
      {
        heading: 'Snapshots and project rollback',
        bullets: [
          'Successful applies record resolved item versions, managed path hashes and modes, secret-bearing flags, unresolved template references, and pre-image identifiers — never rendered secret-bearing bodies.',
          'Restoring a project snapshot validates composition, credentials, drift, and target first. On success it creates a new Current where every restored item is pinned to its historical version and applies using current credential values.',
          'Historical credential values are not retained and cannot be restored; a missing current credential blocks restore and names the key. Pinned Current continues blocking later library updates until Update to latest or a profile apply.',
          'Unmanaged host files are never touched and other projects, library versions, and profiles are unchanged.',
        ],
      },
      {
        heading: 'Item and profile restore',
        bullets: [
          'Restoring an older item version appends a new latest version with the old content and provenance while keeping newer versions. Unpinned projects see pending update/auto-apply; pinned references stay pinned.',
          'Restoring an older profile revision appends a new profile revision with the old selection; project Current selections are unchanged and matching projects can become Headless.',
          'Archiving items and profiles is terminal in version 1. Archived objects cannot be unarchived, edited, restored, or applied, while history remains visible.',
        ],
      },
      {
        heading: 'Drift resolution',
        bullets: [
          'Drift is detected at startup, before every apply, and on project status/history reads when managed paths are missing, changed, mode-changed, type-changed, symlinked, or have added entries inside a managed skill tree. Unmanaged paths do not cause drift.',
          'Drift blocks explicit applies and pauses auto-apply for that project. Resolution choices are Overwrite with app state, Restore last applied, and Cancel / edit Current.',
          'Overwrite and Restore last applied capture encrypted pre-images of existing changed files first, never follow symlinks, and leave target untouched on cancel. Missing files have no pre-image; pre-image bytes are never returned by the API.',
        ],
      },
    ],
  },
  {
    slug: 'security-model',
    title: 'Security model and what is mounted',
    description: 'Mount capabilities, path confinement, API protections, and secrets redaction boundaries.',
    blocks: [
      {
        paragraphs: [
          'The security model is capability by mount plus application-level path confinement. The container is not trusted with anything outside explicitly mounted data, target roots, and the read-only secret.',
        ],
      },
      {
        heading: 'Runtime mounts',
        bullets: [
          '/data (read-write): application database, content-addressed blobs, encrypted credential vault, temporary uploads, and locks.',
          '/app/config/access.json (read-only): generated runtime manifest listing authorized projects and container target paths.',
          '/run/secrets/app_master_key (read-only): host-generated 32-byte master key; never copied into /data.',
          'Each project target /targets/<project-id>/.opencode (read-write): the only live files the app may write.',
          'The container is not given the workspace root, home directory, host project roots, Docker socket, or source repositories.',
        ],
      },
      {
        heading: 'Local HTTP boundary',
        bullets: [
          'Binds only the configured internal port; Compose publishes it on loopback only. CORS is disabled.',
          'Validates Host (DNS-rebinding protection) and Origin; mutating API requests require a per-session CSRF token from GET /api/bootstrap.',
          'Security headers include restrictive Content-Security-Policy, X-Content-Type-Options: nosniff, frame denial, and referrer policy on SPA, API, and error responses.',
          'A single instance per data directory acquires an exclusive lock and refuses concurrent startup.',
          'Imported text is never rendered as raw HTML; Markdown previews sanitize active content; imported code is never executed.',
        ],
      },
      {
        heading: 'File safety',
        bullets: [
          'Symbolic links are never followed in targets or archives; target paths derive only from manifest IDs, never browser-supplied filesystem paths.',
          'Unmanaged files are never overwritten, renamed, deleted, or chmodded. Config takeover is explicit and captures an encrypted baseline pre-image first.',
          'Managed secret-bearing files use mode 0600 and containing managed directories use 0700; no managed file has group/other write permissions or setuid/setgid bits.',
          'Staging occurs inside the target mount with owner-only permissions, durable journaling, idempotent recovery, and cleanup on success/recovery.',
        ],
      },
    ],
  },
  {
    slug: 'data-backup-troubleshooting',
    title: 'Data, backup, troubleshooting, limitations, FAQ & license',
    description: 'Where data lives, backup/restore behavior, recovery from blocked states, non-goals, FAQ, and MIT licensing.',
    blocks: [
      {
        heading: 'Host-owned files and backup',
        bullets: [
          'Application data lives in ./data mounted at /data: SQLite database, blobs, vault ciphertext, uploads, locks.',
          'Host authorization lives in access.json; generated artifacts are docker-compose.yaml and generated/runtime-access.json; the key is .secrets/master.key.',
          'Back up ./data and ./.secrets/master.key separately. Export of /data excludes the master key. Restoring /data without the original key keeps non-secret state only; encrypted credentials and pre-images become unrecoverable.',
          'make stop preserves data/, the key, and host project files. Removing authorization never deletes host files or application history.',
        ],
      },
      {
        heading: 'Troubleshooting blocked states',
        bullets: [
          'config_conflict: two enabled config blocks share a root key; disable or edit one. Every conflicting block/key is named.',
          'secret_missing: add the named credential on Secrets (global or per-project override), then re-apply or restore.',
          'unmanaged_collision: a host file blocks a managed path; rename/remove it on the host or use explicit config takeover for opencode.json.',
          'drift_detected: resolve external changes via Overwrite with app state, Restore last applied, or Cancel / edit Current.',
          'target_unavailable: check <project>/.opencode exists, is a directory, is not a symlink, and is mounted; run make authorized and make restart.',
          'recovery_required: an apply journal could not recover automatically; check target availability/permissions and restart the app. Other projects stay usable.',
          'vault_unavailable: check .secrets/master.key is a 32-byte mode-0600 file and run make restart; clear/re-enter vault entries if tampered.',
        ],
      },
      {
        heading: 'Documented version 1 limitations and non-goals',
        bullets: [
          'No running OpenCode sessions, session switching, process reload detection, or runtime control.',
          'No global ~/.config/opencode target, built-in agents/skills, root AGENTS.md, arbitrary config files, JSONC merging, or whole-project snapshots.',
          'No reading/executing/security-scanning imported scripts or package installation.',
          'No private GitHub repositories, GitLab, generic Git/URL imports, submodules, or background GitHub update tracking.',
          'No multi-user accounts, remote/LAN hosting, secret reveal/download, historical secret rollback, master-key rotation UI, or concurrent app instances on one data directory.',
        ],
      },
      {
        heading: 'FAQ and license',
        bullets: [
          'Does applying reload OpenCode? No. Apply writes files to disk; restart or reload OpenCode (or start a new session) to pick them up.',
          'Can I use the same profile on multiple projects? Yes. Applying the same profile gives each project an independent Current and applied state.',
          'Is Changent affiliated with OpenCode? No. Changent is an independent local tool for OpenCode configuration.',
          'License: MIT. The project is free and open source: use it, change it, and share it under the MIT license in the repository LICENSE file.',
        ],
      },
    ],
  },
];

export function getDocPage(slug: string): DocPage | undefined {
  return docsPages.find((page) => page.slug === slug);
}
export function getDocNeighbors(slug: string): { previous: DocPage | null; next: DocPage | null } {
  const index = docsPages.findIndex((page) => page.slug === slug);
  return {
    previous: index > 0 ? docsPages[index - 1] ?? null : null,
    next: index >= 0 && index < docsPages.length - 1 ? docsPages[index + 1] ?? null : null,
  };
}
