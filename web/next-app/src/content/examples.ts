export interface Example {
  id: string;
  title: string;
  description: string;
  language: string;
  filename: string;
  code: string;
  notes?: string[];
}

export const examples: Example[] = [
  {
    id: 'provider-config-block',
    title: 'Root-level provider config block',
    description: 'A config block contributes one root key with any JSON value. Placeholders remain unresolved templates in the library and are resolved only during apply.',
    language: 'json',
    filename: 'Provider config block value',
    code: `{
  "apiKey": "{{secret:provider_api_key}}",
  "model": "example/model-large",
  "options": {
    "temperature": 0.2,
    "retries": 3
  }
}`,
    notes: [
      'Root key for this block: provider',
      'Do not add an instructions key; Changent generates instructions from active Context documents.',
      'Two enabled blocks with the same root key block apply and name every conflicting block.',
    ],
  },
  {
    id: 'context-and-instructions',
    title: 'Context document wired through instructions',
    description: 'Active Context documents compile to .opencode/context/<slug>.md and populate the generated instructions array sorted by slug.',
    language: 'markdown',
    filename: '.opencode/context/project-guide.md',
    code: `---
title: Project guide
---

# Project conventions

- Run the test suite before proposing changes.
- Authentication example: {{secret:provider_api_key}}
- Escaped literal stays text: {{{{secret:provider_api_key}}}}
`,
    notes: [
      'Generated opencode.json includes "instructions": [".opencode/context/project-guide.md"].',
      'The array is omitted when no context document is active.',
      'Binary files are never templated.',
    ],
  },
  {
    id: 'custom-agent',
    title: 'Custom agent Markdown with YAML frontmatter',
    description: 'Custom agents materialize at .opencode/agents/<slug>.md. Validation is pinned to OpenCode 1.19.6.',
    language: 'markdown',
    filename: '.opencode/agents/reviewer.md',
    code: `---
description: Reviews pull requests for correctness and regressions
mode: subagent
---

Review changes carefully, report concrete findings, and list any risks you could not verify.
`,
    notes: [
      'description is required; optional mode is primary, subagent, or all.',
      'Reserved built-in agent names are rejected.',
      'Slugs are immutable after item creation and match lower-case hyphenated format.',
    ],
  },
  {
    id: 'skill-bundle',
    title: 'Skill bundle and safe upload/import',
    description: 'A skill bundle root contains SKILL.md with YAML frontmatter (name and description). Other regular files are preserved.',
    language: 'markdown',
    filename: '.opencode/skills/release-notes/SKILL.md',
    code: `---
name: release-notes
description: Summarizes merged changes into release notes
---

Use the scripts in this bundle only after reading them. Changent stores files without executing them.
`,
    notes: [
      'Upload a ZIP archive or folder from the Library, or import a public GitHub skill directory pinned to a commit SHA.',
      'Limits: 1,000 files, depth 10, 10 MiB per file, 25 MiB total; symlinks, hard links, special files, and traversal paths are rejected.',
      'The viewer allows safe text editing and opaque binary downloads; there is no execute action.',
    ],
  },
  {
    id: 'secret-reference',
    title: 'Secret references, overrides, and write-only handling',
    description: 'Reference credentials from JSON values or UTF-8 text; global values can be overridden per project.',
    language: 'text',
    filename: 'Placeholder syntax',
    code: `{{secret:provider_api_key}}
{{secret:some-service.token}}
{{{{secret:provider_api_key}}}}

Resolve order: per-project override, then global.
Whitespace inside braces is not allowed; names are case-sensitive.`,
    notes: [
      'Resolution is single-pass and non-recursive. A credential value that looks like a placeholder is inserted literally.',
      'Malformed/unclosed/unresolved references block apply; diagnostics name the key, never the value.',
      'This site never displays credential values; the app clears password inputs after submit.',
    ],
  },
  {
    id: 'project-profile-apply-workflow',
    title: 'Typical project, profile, and apply workflow',
    description: 'Authorize a project on the host, apply a profile explicitly, then verify mounts and reload OpenCode separately.',
    language: 'bash',
    filename: 'Host commands and app steps',
    code: `make init
make add-project NAME=my-project PATH=/absolute/path/to/project
make restart
make authorized

# In Changent:
# 1. Create or import items in Library.
# 2. Create a Profile and toggle Active items.
# 3. Open the project workspace and choose Apply profile to project.
# 4. Confirm replacement if Current is headless or differs.
# 5. Restart or reload OpenCode (or start a new session) to pick up files.

# Later, remove authorization without deleting host files or data:
make remove-project NAME=my-project
make restart`,
    notes: [
      'Applying writes files to project .opencode/; it never reloads a running OpenCode process.',
      'Auto-apply is off by default and is a per-project switch that pauses on external drift.',
      'Restoring a project snapshot pins historical item versions and re-renders using current credential values.',
    ],
  },
];
