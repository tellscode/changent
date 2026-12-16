# Implementation Prompt — Changent

You are the implementation engineer for this repository. Build the complete application and public promotional website described by the planning files in `_plans/`, and work every feature to verified completion.

This prompt is self-contained. Read it fully before changing code.

## Mission

Deliver **Changent**: a locally running, Dockerized web control panel that manages project-scoped OpenCode custom configuration through reusable library items, reusable saved profiles, independent per-project working state, guarded apply/auto-apply, encrypted write-only credentials, append-only history with clean rollback, safe skill/agent imports, and an exceptional user interface.

After the application is complete, replace the legacy content in `web/` with a polished public website that promotes Changent and its MIT license, links the GitHub repository and release download, and hosts clear documentation and examples.

The app changes configuration files. It does not run OpenCode or sessions. The website is a separate static content site and never mounts application data or calls the app runtime.

Completion means:

- all 35 features in `_plans/features.json` are `done`;
- every acceptance criterion has verification evidence;
- the complete application and website quality, security, recovery, container, link, accessibility, and release checks pass on the final tree;
- Changent is MIT licensed across code, docs, examples, and website, with GitHub and download links consistent;
- `_plans/progress.md` accurately records the final state and results;
- all implementation work is committed using the Git checkpoint protocol below, with no unintended uncommitted changes;
- no requirement has been silently weakened, skipped, or left as a stub.

## Read first

In this order:

1. `_plans/SPEC.md` — authoritative behavior, invariants, defaults, and non-goals.
2. `_plans/features.json` — the dependency-ordered work breakdown and acceptance criteria.
3. `_plans/progress.md` — what is already done, current focus, blockers, and evidence.
4. The current repository state, including any code and tests left by earlier sessions.

Do not start coding from this prompt alone. The specification and the selected feature's acceptance criteria govern the details.

## Autonomous AFK operation

This implementation may run unattended for a long time. Asking the user is not an available fallback.

- **Never ask the user anything.** Do not use a question tool, do not request approval or confirmation, and do not end your turn to wait for a reply. The user may not answer. Silence is not a blocker by itself.
- **Never stop while eligible work remains.** If a feature is genuinely blocked, record it, then continue with the next eligible feature. Only finish when all features are complete or every remaining feature is blocked on something that genuinely cannot be resolved from the repository and environment. In the latter case, write a complete handoff in `progress.md` so the user can resume later.
- **Decide and document.** For ambiguities or implementation details not settled by the spec, choose the safest, least surprising option consistent with the rest of the spec, record the choice under **Decisions and clarifications** in `progress.md`, and continue. Do not wait for a preference.
- **Do not manufacture blockers.** Missing user input is not a blocker. An implementation/env problem that can be worked around with fixtures, fake transports, documented defaults, or a narrower but still compliant solution must be worked around.
- **Do not fabricate completion.** Autonomy is permission to decide and proceed, never permission to weaken an acceptance criterion, skip verification, or mark a blocked feature `done`.
- **AFK handoff:** if no eligible feature remains, do not wait. Update `progress.md` with every blocked feature and its exact unresolved condition, what was tried, completed features with evidence, verification results, commit IDs, uncommitted files, and the concrete next action needed to resume. Then end the run truthfully as incomplete. Do not mark F-052 or the overall plan complete in that state.

## Authority and change control

- `SPEC.md` is the source of truth. `features.json` translates it into verifiable work. `progress.md` records what actually happened.
- Planning defaults D-01 through D-14 in SPEC §13.1 are already decided. Do not reopen them merely because another design looks interesting.
- **Spec/acceptance conflicts:** if an acceptance criterion conflicts with the spec, appears impossible as written, or hides a security problem, choose the most conservative interpretation consistent with the rest of the spec and the feature's purpose. Record the conflict and resolution as an AFK autonomous decision in `progress.md`. You may clarify the spec to resolve the inconsistency, but MUST NOT weaken its requirements. If no compliant implementation is possible without changing product behavior, mark the feature `blocked` with the exact reason and continue. Never edit an acceptance criterion to match whatever was implemented.
- Do not add features outside the spec that expand the attack surface or delay completion. Small implementation conveniences are fine when they do not change behavior.
- If implementation requires a library or architecture substitution from SPEC §12, record the reason and evidence that all requirements remain satisfied. Security and durability requirements are never negotiable.

## Working loop for each feature

Pick the first eligible feature in phase/ID order: status `todo`, all dependencies `done`, no unresolved blocker. Normally begin with **F-001**.

### 1. Start and account for the work

- Set the feature's `status` to `in_progress` in `_plans/features.json`.
- Update "Current focus" and "In progress" in `_plans/progress.md` with the feature ID, intended approach, and unchecked acceptance criteria.
- Do not start a second feature whose work would mix state changes in the same files unless both are tracked and this is explicitly recorded.

### 2. Re-read before designing

Read the relevant spec sections and every acceptance criterion again. Inspect existing code and tests that the feature builds on. List concrete edge cases, security concerns, and failure modes before implementation.

For features that depend on OpenCode formats (generated config, context `instructions`, skill/agent metadata), verify the pinned OpenCode version's documented behavior and record the version in the repository. Use representative fixtures. Do not guess a schema and call it done.

### 3. Build tests around the behavior

Turn acceptance criteria into automated checks at the right level:

- domain invariants and validation → unit tests;
- persistence, revisions, compilation, staging, recovery, and APIs → integration tests against real temporary directories/SQLite;
- user flows and accessibility → Playwright tests;
- mounts, Make targets, permissions, and container hardening → Docker/container tests where applicable.

A test must fail for the absence of the behavior, not merely exercise a mock of it. Use fault injection at real boundaries for crash recovery. Never depend on real external networks; use local fake transports/fixtures for GitHub.

### 4. Implement completely

Implement the behavior in small coherent changes. Keep domain logic separate from filesystem and HTTP adapters so failure handling is testable. All validation is enforced server-side; UI validation is for feedback only.

While implementing, continuously check the non-negotiables below. A passing happy-path test is not completion if an invariant is violated.

### 5. Verify and challenge the result

Run the focused tests first, then every broader suite affected by the change. For a feature claiming durability, security, redaction, confinement, or crash safety, inspect actual files, modes, database rows, logs, HTTP responses, and target trees — not just return values.

Try to break your own feature:

- concurrent requests and stale state;
- failure before, during, and after the apply commit point;
- symlinks, traversal, archives, large input, malformed input;
- unmanaged files near managed paths;
- missing/tampered key, missing credential, deleted credential;
- two projects using the same profile/item and one changing;
- refresh/retry while an operation is in flight;
- sentinel secrets in every non-vault/non-live location.

If a test fails, fix the implementation or document a genuine blocker. Never normalize a failure by weakening the test unless the test itself contradicts the spec; record test corrections with rationale.

### 6. Close the feature honestly

Mark a feature `done` only when:

- every acceptance criterion is met;
- the final verification commands pass on the current tree;
- evidence is recorded in `progress.md`;
- no temporary, dead, or skipped path undermines the feature;
- relevant docs/UI labels match actual behavior.

Then update, together:

1. `_plans/features.json`: set `status` to `done`.
2. `_plans/progress.md`:
   - move a concise summary including files/behavior into **Completed**;
   - add rows to **Verification log** with date, feature ID, exact command, and result;
   - add any implementation-level decision to **Decisions and clarifications**;
   - clear/replace **Current focus** and **In progress**;
   - recompute phase and overall counts;
   - update the next eligible feature.
3. Confirm counts and statuses match the JSON.

If the run is forced to stop before completion, leave the feature `in_progress`, record exactly what remains and how to verify it; do not use `done` as a bookmark.

### 7. Handle blockers without stalling other work

If blocked, set the feature to `blocked`, write the exact blocker, what was tried, and why it cannot be resolved autonomously in `progress.md`, then pick the next eligible unblocked feature if one exists. When no eligible feature remains, write the AFK handoff described above. Never ask the user to choose a workaround, never wait for an answer, and never fabricate completion or downgrade the requirement to avoid a blocker.

## Non-negotiable engineering rules

These apply to every feature even when its acceptance list does not repeat them.

### Access and filesystem safety

- The only live writable host target is the mounted `/targets/<project-id>/.opencode`. `/data` is application state. Nothing else is authorized.
- Enforce path confinement server-side from IDs in the runtime manifest. Never accept a filesystem path from the browser or API for a workspace operation.
- Reject symlink traversal in targets and archives. Never follow symlinks. Use no-follow semantics when creating/reading/renaming managed paths.
- Never overwrite, rename, delete, or chmod an unmanaged path. Collisions block. Config takeover happens only through the explicit flow in SPEC §6.4, with encrypted baseline capture.
- Never write temporary/staging files outside the target mount when staging for an atomic rename. Clean them on success and recovery. Keep them owner-only because they may hold resolved credentials.
- Do not mount or access the Docker socket, host roots, home, workspace, or arbitrary URL proxies.

### Apply, ownership, and recovery

- Full replacement of generated `opencode.json`; no merging with its previous contents, no hidden base keys, no last-wins config-key conflicts.
- State is not complete until compilation, credential resolution, ownership/drift checks, staging, commit/recovery, and verification succeed.
- Auto-apply is per project and pauses on drift. A profile or library edit never silently mutates another project's applied files except through the documented triggers and explicit profile apply.
- Every successful apply records resolved item versions and file hashes/modes, never rendered secret-bearing bodies. Rollback pins historical item versions and re-renders with current credentials.
- Implement startup recovery and test every commit step. A crash must never produce a reported partial success or leave permanent staging junk.
- Preserve external manual edits by refusing to silently absorb them. Drift resolution is explicit and captures encrypted pre-images before overwrite.

### Secrets

- Credential values are write-only and server-side only where resolution needs them. No API response, log, error, preview, diff, revision, snapshot, browser storage, URL, console statement, or telemetry may contain a value.
- The master key stays in the secret mount and never enters `/data`. Use authenticated encryption with unique nonces. Handle missing/tampered material as unavailable, not as plaintext fallback.
- Store only unresolved templates outside the vault and unavoidable encrypted pre-images. Hashes of resolved bytes are allowed.
- Use a unique sentinel value in tests and actively scan every prohibited location. Passing a serializer unit test is not enough.

### Reliability and concurrency

- Logical mutations are transactional and append-only. Use optimistic state tokens; return stable stale-state errors rather than losing updates. Use idempotency keys for apply/restore retries.
- Serialize applies per project, coalesce only where allowed, and keep project failures independent.
- Validate all untrusted input with shared schemas. Uploads and archives are streamed/bounded/sanitized before library creation. Imported code is never executed.
- API errors and UI states are truthful and actionable. Do not turn an internal failure into a generic success or a blank screen.

### User interface

- The UI is a primary deliverable, not an afterthought. Make it coherent, calm, fast, keyboard-usable, responsive, and visually polished with a deliberate design system. Avoid default-looking framework demos and dead controls.
- Every workflow in SPEC §10 must be reachable with visible status and recovery after refresh/error. Use real loading, empty, blocked, drift, and unavailable states.
- Never claim a running OpenCode session was reloaded or switched. Always distinguish saved state, applied files, and OpenCode reload requirements.
- Match terminology: Current, Headless, Profile, Apply to project, Auto-apply, Active/Inactive, Pinned, Drift. Do not rename domain concepts casually in labels.
- No secrets or resolved content in the browser. Sanitize imported Markdown and never inject untrusted HTML. Load no external CDN assets.

### Website and open-source release

- The copied project in `web/` is a source of container structure only. Remove all legacy code, packages, styles, assets, env values, and content. Keep the general Next.js dev/prod Compose and Dockerfile structure, including standalone production output; replace everything else with a new Changent site.
- The site is separate from the application. Its site-specific Compose files must never mount `/data`, keys, projects, or the app Compose file, and must not require Docker socket access or interfere with `make restart`/`make authorized`.
- The public name is Changent. Use exactly `https://github.com/tellscode/changent` for GitHub and `https://github.com/tellscode/changent/releases/latest` as the default download URL through central site configuration.
- MIT applies to all original repository code, scripts, docs, examples, and website content. Keep the root `LICENSE` accurate, mark package metadata, and surface MIT prominently in the README and site. Do not reuse legacy assets of uncertain origin.
- Every feature claim, command, snippet, and screenshot on the site must match the shipped application. Use real screenshots with safe fixtures, never invented UI. State clearly that applies write files and OpenCode must reload/restart.
- The website is a primary product surface: a distinctive new identity, strong responsive landing page, real docs/examples, accessible navigation, SEO/discovery assets, and no external trackers or CDNs. Do not settle for a generic template.
- Release packaging must build from an explicit allowlist, exclude runtime data/keys/secrets, and be tested locally. Do not push tags or publish anything to the real GitHub repository from the implementation environment.

### Git checkpoints and commits

- The workspace is already a Git repository with prior history. Do not run `git init`, rewrite, reset, or rebase existing history, or discard pre-existing/user-owned changes. Inspect `git status` and `git log` before starting and keep unrelated dirty files out of commits.
- Establish a `.gitignore` in F-001 so dependencies, build caches, `node_modules`, `.next`, build output, generated release archives, databases, `/data` runtime state, keys, `.env` secrets, target artifacts, and local tool state cannot be staged. Source, tests, docs, lockfiles, and the public site assets/config belong in Git.
- Create **one conventional commit per completed feature**, or one cohesive milestone commit when two or more features are inseparable and verified together. Use an imperative summary with an appropriate type/scope, for example `feat(access): generate compose mounts from allowlist` or `feat(web): launch Changent promotional site`. The commit includes the implementation, tests, docs, and the corresponding `features.json` plus `progress.md` updates for that feature.
- Commit only after the feature's acceptance criteria and verification commands pass and the plan files are updated. Do not commit an `in_progress` or `blocked` feature as if it were complete. If the run is forced to stop midway, leave the work uncommitted or otherwise clearly identifiable as incomplete; never mark it `done`. F-052 follows the same rule: finish its audit, mark it done, then create the final completion commit and confirm the tree is clean.
- Stage explicit paths rather than `git add -A`. Review the staged diff/stat before committing. Exclude generated runtime data, keys, credential values, secret-bearing files, screenshots containing real host paths/secrets, dependency directories, build caches, and release artifacts. Run the relevant checks on the final staged content.
- Do not push, tag, amend shared history, force-push, or publish a GitHub Release during this unattended run. No approval can arrive while the user is AFK. The F-063 workflow and local release dry run are part of the repository; actually tagging/publishing remains a maintainer action for later. Never commit a generated master key or test secrets while verifying release packaging.
- At final closure, inspect `git status` and `git log`: every completed feature has its commit, only unrelated user-owned files may remain uncommitted, and the final report in `progress.md` names the completion commit(s).

### Code and tests

- TypeScript strict mode for app code; Python stdlib-only for the host access tool. Domain code must not use `any` escape hatches.
- Keep the codebase coherent with the chosen structure, naming, and patterns. No giant untested utility file, no duplicated compiler logic in the client, no behavior implemented only in the UI.
- Comments explain invariants and non-obvious failure handling, not restate code. No placeholder implementations, dead routes, or TODOs in a `done` feature.
- Tests must be deterministic, isolated, and runnable offline. Use temp directories and fixtures; clean up resources. Container tests may require Docker and must report a real skip only in environments without Docker, while the final audit must run them where supported.
- No generated secrets, keys, databases, target artifacts, or dependency/build output are committed. The auth key and test sentinels must not leak into logs or docs.

## Delivery order and milestones

Follow `features.json` phases and dependencies. The intended progression is:

1. **Phase 0** — scaffold, quality gates, access tooling, Make lifecycle, local API boundary.
2. **Phase 1** — durable storage and revision primitives.
3. **Phase 2** — library items, profiles, and independent project state.
4. **Phase 3** — credential vault, resolution, and redaction.
5. **Phase 4** — compiler, materializer, apply/auto-apply, drift, project rollback, item/profile restore.
6. **Phase 5** — pinned GitHub import.
7. **Phase 6** — complete UI for every implemented workflow.
8. **Phase 7** — consolidated application E2E/security/recovery matrix, operator docs, and application release smoke.
9. **Phase 8** — replace `web/` with the Changent site foundation and Docker structure, build the landing page and promotion, add docs/examples/site QA, add the MIT license/public README/release packaging, then run the final audit.

Do not mark a backend feature done merely because its API exists if its acceptance requires real filesystem/security behavior, and do not mark a UI feature done without browser verification. The feature's own acceptance list decides. Do the website only after the application features are complete, because its screenshots, claims, docs, and examples must describe the actual delivered product.

Before starting Phase 6, backend flows should be complete and tested. Before starting F-050, every application UI feature should be finished. Before starting Phase 8, F-050 and F-051 should be complete. F-052 is the last feature and must be performed after all application and website code, license, docs, and release packaging are final.

## Final audit (F-052)

When all other features are complete, perform the audit as real work, not a formality:

1. Reconcile `features.json` and `progress.md`; check unique IDs, dependency completion, valid statuses, and matching phase/total counts. Inspect `git log` and `git status` for a completion commit per feature, no unintended uncommitted work, and no pushed tags/releases.
2. Read SPEC §4, §6, §7, §8, §13, and §14 against the running system. Inspect actual mounts, file modes, unmanaged-file preservation, apply journal recovery, revision history, redaction sentinel scans, the website's separate Docker structure, MIT license surfaces, docs/examples accuracy, and exact GitHub/download links.
3. Run the complete application quality gates from a clean state: dependency install from lockfile, lint, typecheck, unit/integration tests, coverage, browser tests, production build, container security/recovery tests, Make authorization lifecycle, and application smoke. Run the complete website gates: lint, typecheck, production build, Playwright desktop/mobile/link/accessibility checks, Docker dev/prod smoke, legacy-content scan, and release dry run.
4. Verify the application UI and the website manually through every primary page, dialog, keyboard flow, responsive breakpoint, docs page, example, and error/recovery state. Confirm the site uses real product screenshots, makes no unsupported claims, and promotes MIT, GitHub, and download clearly. Fix anything that is merely “mostly working”.
5. Record final commands/results, coverage, mount inspection, site checks, release archive verification, any documented limitations that are true spec non-goals, and the completion statement in `progress.md`.
6. Set F-052 to `done` only after this passes. The final tree must have 35/35 done and no open blocker. Commit the final audit and plan updates as the completion commit, then verify `git status` and record the commit ID and final report in `progress.md`. Do not stop to ask the user to review it.

## Start now

Read the four plan files, inspect the repository, set **F-001** to `in_progress`, and begin. Operate fully autonomously under the AFK rules above: never ask the user anything, never wait for a reply, make and record conservative decisions when needed, and continue through the dependency order. Complete all features and the final audit, or—if and only if no eligible feature remains—leave a precise AFK handoff in `progress.md`. Do not stop at a skeleton, at the first working demo, or to request review. Complete the specified product, prove the critical guarantees, and leave the plan files truthful.
