# Implementation Progress

| Field | Value |
| --- | --- |
| Plan | [`SPEC.md`](./SPEC.md) / [`features.json`](./features.json) / [`PROMPT.md`](./PROMPT.md) |
| Last updated | 2026-12-16 |
| Overall | **0 / 35 features done** |
| Current focus | None — implementation has not started |
| Next eligible feature | **F-001** — Scaffold the application and quality gates |

`features.json` is the authoritative state for each feature. This file records the current focus, evidence, verification history, decisions, and blockers. Counts here must always match the JSON.

## Status by phase

| Phase | Name | Done | Total |
| --- | --- | ---: | ---: |
| 0 | Foundation and access boundary | 0 | 4 |
| 1 | Persistence and history | 0 | 2 |
| 2 | Library, profiles, and project state | 0 | 5 |
| 3 | Credentials | 0 | 2 |
| 4 | Compilation, apply, and rollback | 0 | 6 |
| 5 | Imports | 0 | 1 |
| 6 | User interface | 0 | 8 |
| 7 | Verification and operator delivery | 0 | 2 |
| 8 | Promotional website, open-source release, and final closure | 0 | 5 |
| **Total** | | **0** | **35** |

## Completed

_None._

A feature is listed here only when every acceptance criterion is met, its verification commands pass on the current tree, and the corresponding entry in `features.json` is `done`.

## In progress

_None._

When work starts, record:

- the feature ID and title;
- the implementation approach and files being changed;
- the acceptance criteria still unchecked;
- verification commands run so far and their results.

## Blocked

_None._

A blocker must name the feature, the exact condition preventing progress, what was tried, and what decision or fix is needed. Do not mark a feature `done` to work around a blocker.

## Verification log

Append newest entries at the top. Include the date, feature ID(s), exact command, and result. Link or summarize report artifacts; never paste credential values or resolved secret-bearing files.

| Date | Feature | Command | Result |
| --- | --- | --- | --- |
| — | — | No implementation verification run yet | — |

## Decisions and clarifications

The planning defaults are recorded as D-01 through D-14 in [SPEC §13.1](./SPEC.md#131-defaults-chosen-during-planning) and are binding for implementation unless a genuine contradiction is found. New implementation-level decisions that do not change behavior belong here, with date, rationale, and affected feature IDs. Any change to behavior requires the spec to be updated first and called out explicitly; never silently weaken acceptance criteria.

- **2026-12-16 — Planning baseline created.** The specification, feature breakdown, progress tracker, and implementation prompt were written under `_plans/`. No application code exists and no features are marked complete.
- **2026-12-16 — Plan extended with the final public-release phase.** Phase 8 and F-060–F-063 add the Changent promotional site under `web/`, MIT licensing, documentation/examples, and release/download packaging; the final audit F-052 now depends on them. The copied `web/` directory is legacy input only and is scheduled for full replacement in F-060; nothing in it is authorized or reused as application code.

## Notes for the next session

- Read `_plans/SPEC.md` first, then the selected feature in `_plans/features.json`, then `_plans/PROMPT.md`.
- Start with **F-001**. Follow the dependency order; do not start a feature whose dependencies are not `done` unless the user explicitly changes the plan.
- The existing `web/` folder is a copied legacy Next.js project. Do not preserve its source, dependencies, assets, or content; F-060 keeps only the general dev/prod Docker structure and replaces everything inside it. The website is the final implementation phase, after the application and its operator smoke tests are complete.
- Keep this file in sync with `features.json` at the end of every work session, including when work stops partway through a feature.
