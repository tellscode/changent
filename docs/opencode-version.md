# Pinned OpenCode version

Changent targets **OpenCode 1.19.6** (`opencode-ai` npm version 1.19.6) for its
project-scoped file shapes:

- Generated config file: `.opencode/opencode.json` (strict JSON; full replacement by Changent).
- Context documents: `.opencode/context/<slug>.md`, wired through the generated root
  `instructions` array as `.opencode/context/<slug>.md` paths sorted by slug.
- Custom agents: `.opencode/agents/<slug>.md` with YAML frontmatter requiring a
  non-empty `description` and optional `mode` (`primary`, `subagent`, or `all`;
  default `all`). Built-in agent names (`build`, `plan`, `general`, `explore`,
  `compaction`, `title`, `summary`) are rejected.
- Skill bundles: `.opencode/skills/<slug>/SKILL.md` with YAML frontmatter
  requiring `name` and `description`, plus preserved regular bundle files.

Representative fixtures live in `packages/server/test/fixtures/agents/`. Applying
files never reloads a running OpenCode process; users restart or reload OpenCode
(or start a new session) to pick up changes.
