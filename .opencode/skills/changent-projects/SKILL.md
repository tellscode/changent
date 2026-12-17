---
name: changent-projects
description: Add one or more project directories to Changent, discover OpenCode configuration under each project's .opencode directory, create missing .opencode targets, import context documents, skills, custom agents, and config blocks into the Changent library, and build a per-project Changent profile. Use when asked to onboard, register, or sync projects with Changent, or to import existing OpenCode project configuration into Changent.
---

# Changent Project Onboarding

Use this skill on the host where the Changent repository and Docker daemon run. It authorizes projects through `make`, imports their `.opencode` configuration through the local HTTP API, and never applies profiles or overwrites OpenCode config files.

## Requirements

- Run commands from the Changent repository root.
- The app must answer at its loopback URL (`http://127.0.0.1:3000` by default, or `CHANGENT_PORT` / `--url`).
- `python3` 3.11+ with the standard library only.
- Do not hand-edit `access.json`, `docker-compose.yaml`, or `generated/runtime-access.json`; use the Make targets.

## Inputs

Accept one or more absolute directory paths. Each input may be:

- an explicit project directory (contains `.opencode` or root `opencode.json`/`opencode.jsonc`, or is a new project whose `.opencode` should be created), or
- a parent directory whose immediate child directories contain OpenCode config; the skill scans those children.

Derive each project slug from its folder name (`lowercase-with-hyphens`) unless already authorized. Report collisions and rely on the script's suffixing for new projects.

## Workflow

1. Run a dry-run first and review the discovered projects, slugs, counts, and warnings:
   ```bash
   python3 .opencode/skills/changent-projects/scripts/sync_projects.py --dry-run <path>...
   ```
2. If the list is correct, run the sync:
   ```bash
   python3 .opencode/skills/changent-projects/scripts/sync_projects.py <path>...
   ```
   The script:
   - authorizes missing projects with `make add-project NAME=<slug> PROJECT_PATH=<path>`;
   - creates `<path>/.opencode` when absent via `add-project`;
   - runs `make restart` when authorization changed or mounts are out of sync/not running;
   - verifies the projects are listed and available through `/api/projects`;
   - imports `.opencode/context/*.md`, `.opencode/agents/*.md`, `.opencode/skills/<slug>/`, and root keys of `.opencode/opencode.json` into library items;
   - skips existing items with the same category and slug (never overwrites them);
   - creates or updates the profile `imported-<project-slug>` with all imported/discovered items;
   - leaves the profile unapplied.
3. Report the script result to the user:
   - authorized project IDs and slugs;
   - created versus reused items;
   - profile name and ID;
   - warnings, skipped files, and any failures.
4. Tell the user to review the profile in Changent and apply it explicitly in the UI if desired. Applying a profile that writes an existing `.opencode/opencode.json` requires the explicit takeover confirmation in the UI.

## Import Mapping and Limits

- `.opencode/context/<slug>.md` -> context item with the same slug.
- `.opencode/agents/<slug>.md` -> agent item with the same slug; built-in names (`build`, `plan`, `general`, `explore`, `compaction`, `title`, `summary`) are skipped.
- `.opencode/skills/<slug>/` containing `SKILL.md` -> skill bundle uploaded with the same slug.
- `.opencode/opencode.json` root keys -> one config item per key; the reserved `instructions` key is ignored because the app generates it from context items. Config keys are slugified for item slugs; collisions are skipped with a warning.
- Root `opencode.json`/`opencode.jsonc`, `.opencode/commands`, `.opencode/plugins`, and `.opencode/tools` are reported but not imported or modified.
- Item slugs are validated as `^[a-z0-9]+(?:-[a-z0-9]+)*$`. Invalid names are skipped and reported.
- Credential placeholders such as `{{secret:name}}` are preserved verbatim; tell the user to add required credentials on the Secrets page before applying.

## Boundaries

- Never apply a profile, resolve drift, overwrite config, or take over `opencode.json` automatically.
- Never delete project files, remove authorizations, or archive library items.
- Never print secret values; the script reads config content only to import it into the local app.
- Fix reported validation errors (bad slug, invalid frontmatter, conflicting config keys, symlinked paths) and rerun; the script is idempotent.
