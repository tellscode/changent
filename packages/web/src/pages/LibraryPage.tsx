import { useEffect, useMemo, useState } from 'react';
import {
  ITEM_CATEGORIES,
  findCredentialNames,
  validateConfigKey,
  type ItemCategory,
} from '@changent/shared';
import {
  ApiError,
  api,
  friendlyErrorMessage,
  type ItemDetail,
  type ItemSummary,
  type ItemVersionSummary,
  type ProjectSummaryWithAvailability,
  type ProfileSummary,
} from '../api';
import { Badge, Button, Dialog, EmptyState, ErrorBanner, Field, Notice, Spinner } from '../ui';
import { Link } from '../router';
import { HighlightedText } from '../components/HighlightedText';
import { GitHubImportDialog, SkillBundleDialog, SkillUploadDialog } from '../components/SkillDialogs';
import { formatTime } from '../format';

const CATEGORY_LABEL: Record<ItemCategory, string> = {
  config: 'Config',
  context: 'Context',
  skill: 'Skills',
  agent: 'Agents',
};

export function LibraryPage(props: { projects: ProjectSummaryWithAvailability[]; onChanged: () => void }) {
  const [items, setItems] = useState<ItemSummary[] | null>(null);
  const [archived, setArchived] = useState<ItemSummary[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'all' | ItemCategory>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [editor, setEditor] = useState<{ mode: 'create' } | { mode: 'edit'; item: ItemDetail } | null>(null);
  const [historyItem, setHistoryItem] = useState<ItemSummary | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<ItemSummary | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [credentialNames, setCredentialNames] = useState<Set<string>>(new Set());
  const [itemDetails, setItemDetails] = useState<Record<string, ItemDetail>>({});
  const [archiveError, setArchiveError] = useState<unknown>(null);
  const [archiving, setArchiving] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [skillItemId, setSkillItemId] = useState<string | null>(null);

  async function load() {
    setError(null);
    try {
      const [activeResult, archivedResult, profileList, secretResult] = await Promise.all([
        api.listItems({ limit: 200 }),
        api.listItems({ limit: 200, includeArchived: true }),
        api.listProfiles(),
        api.listSecrets().catch(() => ({ credentials: [] })),
      ]);
      setItems(activeResult.items);
      setArchived(archivedResult.items.filter((item) => item.archivedAt !== null));
      setProfiles(profileList);
      setCredentialNames(new Set(secretResult.credentials.map((cred) => cred.name)));
      const details = await Promise.all(
        activeResult.items.map(async (item) => {
          try {
            return [item.id, await api.getItem(item.id)] as const;
          } catch {
            return null;
          }
        }),
      );
      setItemDetails(Object.fromEntries(details.filter((entry): entry is readonly [string, ItemDetail] => entry !== null)));
    } catch (err) {
      setError(err);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const filtered = useMemo(() => {
    const source = showArchived ? [...(items ?? []), ...archived] : items ?? [];
    const q = query.trim().toLowerCase();
    return source.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return (
        item.displayName.toLowerCase().includes(q) ||
        item.slug.toLowerCase().includes(q) ||
        (item.description ?? '').toLowerCase().includes(q) ||
        (item.configKey ?? '').toLowerCase().includes(q)
      );
    });
  }, [items, archived, query, category, showArchived]);

  async function handleArchiveConfirm() {
    if (!archiveTarget) return;
    setArchiving(true);
    setArchiveError(null);
    try {
      await api.archiveItem(archiveTarget.id, archiveTarget.token);
      setArchiveTarget(null);
      setNotice(`Archived "${archiveTarget.displayName}". Its history remains visible.`);
      await load();
      props.onChanged();
    } catch (err) {
      setArchiveError(err);
    } finally {
      setArchiving(false);
    }
  }

  async function handleEditorSaved(message: string) {
    setEditor(null);
    setNotice(message);
    await load();
    props.onChanged();
  }

  function placeholdersFor(item: ItemSummary): string[] {
    const detail = itemDetails[item.id];
    if (!detail) return [];
    const content = detail.content;
    const text =
      item.category === 'config'
        ? JSON.stringify(content.value ?? null)
        : item.category === 'context'
          ? String(content.body ?? '')
          : item.category === 'agent'
            ? String(content.content ?? '')
            : '';
    return findCredentialNames(text);
  }

  return (
    <section className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Library</p>
          <h1>Reusable configuration items</h1>
          <p className="lede">Curate config blocks, context documents, skills, and agents once, then reuse them in profiles and projects.</p>
        </div>
        <div className="inline-actions">
          <Button variant="primary" onClick={() => setEditor({ mode: 'create' })}>
            Create item
          </Button>
          <Button onClick={() => setUploadOpen(true)}>Upload skill</Button>
          <Button onClick={() => setGithubOpen(true)}>Import from GitHub</Button>
        </div>
      </header>

      {error ? <ErrorBanner error={error} onRetry={() => void load()} /> : null}
      {notice ? (
        <Notice tone="good" title="Library updated">
          {notice}
        </Notice>
      ) : null}

      <div className="panel">
        <div className="row">
          <Field label="Search library">
            <input
              type="search"
              value={query}
              placeholder="Search by name, slug, key…"
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search library"
            />
          </Field>
          <div className="auto">
            <label className="switch-row">
              <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
              Show archived
            </label>
          </div>
        </div>
        <div className="pill-filter" role="group" aria-label="Filter by category">
          <button type="button" className={`btn btn-sm${category === 'all' ? ' selected' : ''}`} onClick={() => setCategory('all')}>
            All
          </button>
          {ITEM_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              className={`btn btn-sm${category === cat ? ' selected' : ''}`}
              onClick={() => setCategory(cat)}
            >
              {CATEGORY_LABEL[cat]}
            </button>
          ))}
        </div>
      </div>

      {!items && !error ? <Spinner label="Loading library" /> : null}
      {items && filtered.length === 0 ? (
        <EmptyState
          title={items.length === 0 ? 'No library items yet' : 'No items match these filters'}
          action={
            items.length === 0 ? (
              <Button variant="primary" onClick={() => setEditor({ mode: 'create' })}>
                Create first item
              </Button>
            ) : null
          }
        >
          {items.length === 0
            ? 'Create an authored config block, context document, or agent, or upload/import a skill bundle to get started.'
            : 'Adjust the search or category filter.'}
        </EmptyState>
      ) : null}

      {filtered.length > 0 ? (
        <div className="card-grid">
          {filtered.map((item) => (
            <article className="card item-summary-card" key={item.id}>
              <div className="card-title-row">
                <h2>{item.displayName}</h2>
                <Badge tone="info">{CATEGORY_LABEL[item.category]}</Badge>
              </div>
              <p className="mono muted small">{item.slug}</p>
              {item.description ? <p>{item.description}</p> : null}
              <div className="item-badges">
                {item.archivedAt ? <Badge tone="warn">Archived</Badge> : null}
                <Badge tone={item.unattached ? 'warn' : 'neutral'}>{item.unattached ? 'Unattached' : `Used by ${item.referenceCount}`}</Badge>
                <Badge title="Provenance source">Source: {item.provenance.source}</Badge>
                <Badge title="Latest version">v{item.latestVersionNumber}</Badge>
                {item.configKey ? <Badge>Key: {item.configKey}</Badge> : null}
              </div>
              {placeholdersFor(item).length > 0 ? (
                <div className="placeholder-summary">
                  {placeholdersFor(item).map((name) => {
                    const unresolved = !credentialNames.has(name);
                    return (
                      <span key={name}>
                        <code>{`{{secret:${name}}}`}</code>{' '}
                        {unresolved ? (
                          <>
                            <Badge tone="bad">Unresolved placeholder</Badge>{' '}
                            <Link to={`/secrets?focus=${encodeURIComponent(name)}`}>Add {name}</Link>
                          </>
                        ) : (
                          <Badge tone="good">Credential available</Badge>
                        )}
                      </span>
                    );
                  })}
                </div>
              ) : null}
              {item.profileIds.length + item.projectIds.length > 0 ? (
                <p className="muted small">
                  Referenced by{' '}
                  {item.profileIds.length > 0
                    ? `profile(s): ${item.profileIds.map((id) => profiles.find((p) => p.id === id)?.name ?? id).join(', ')}`
                    : 'no profiles'}
                  ;{' '}
                  {item.projectIds.length > 0
                    ? `project(s): ${item.projectIds
                        .map((id) => props.projects.find((p) => p.id === id)?.name ?? id)
                        .join(', ')}`
                    : 'no projects'}
                  .
                </p>
              ) : null}
              <div className="card-actions">
                {!item.archivedAt && item.category === 'skill' ? (
                  <Button variant="primary" onClick={() => setSkillItemId(item.id)}>
                    Files &amp; editor
                  </Button>
                ) : null}
                {!item.archivedAt && item.category !== 'skill' ? (
                  <Button
                    variant="primary"
                    onClick={() => {
                      void api
                        .getItem(item.id)
                        .then((detail) => setEditor({ mode: 'edit', item: detail }))
                        .catch((err) => setError(err));
                    }}
                  >
                    Edit
                  </Button>
                ) : null}
                <Button onClick={() => setHistoryItem(item)}>Version history</Button>
                {!item.archivedAt ? (
                  <Button
                    variant="danger"
                    disabled={item.referenceCount > 0}
                    title={
                      item.referenceCount > 0
                        ? `Referenced by ${item.profileIds.length} profile(s) and ${item.projectIds.length} project(s)`
                        : 'Archive this item'
                    }
                    onClick={() => {
                      setArchiveError(null);
                      setArchiveTarget(item);
                    }}
                  >
                    Archive
                  </Button>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      ) : null}

      {editor ? (
        <ItemEditorDialog
          state={editor}
          onClose={() => setEditor(null)}
          onSaved={(message) => void handleEditorSaved(message)}
        />
      ) : null}

      {uploadOpen ? (
        <SkillUploadDialog
          onClose={() => setUploadOpen(false)}
          onSaved={(message) => {
            setUploadOpen(false);
            void handleEditorSaved(message);
          }}
        />
      ) : null}
      {githubOpen ? (
        <GitHubImportDialog
          existingItems={[...(items ?? []), ...archived]}
          onClose={() => setGithubOpen(false)}
          onSaved={(message) => {
            setGithubOpen(false);
            void handleEditorSaved(message);
          }}
        />
      ) : null}
      {skillItemId ? (
        <SkillBundleDialog
          itemId={skillItemId}
          onClose={() => setSkillItemId(null)}
          onChanged={(message) => {
            setNotice(message);
            void load();
          }}
        />
      ) : null}
      {historyItem ? <VersionHistoryDialog item={historyItem} onClose={() => setHistoryItem(null)} onRestored={() => void load()} /> : null}

      <Dialog
        open={archiveTarget !== null}
        title={archiveTarget ? `Archive "${archiveTarget.displayName}"?` : 'Archive item'}
        onClose={() => setArchiveTarget(null)}
        footer={
          <>
            <Button onClick={() => setArchiveTarget(null)}>Cancel</Button>
            <Button variant="danger" busy={archiving} onClick={() => void handleArchiveConfirm()}>
              Archive item
            </Button>
          </>
        }
      >
        <p>
          Archiving is terminal in version 1. The item cannot be unarchived, edited, restored, or newly enabled. Its history
          remains visible.
        </p>
        {archiveError ? <ErrorBanner error={archiveError} /> : null}
        {archiveTarget && archiveTarget.referenceCount > 0 ? (
          <Notice tone="bad" title="Referenced item">
            Remove this item from {archiveTarget.profileIds.length} profile(s){' '}
            {archiveTarget.profileIds.map((id) => profiles.find((p) => p.id === id)?.name ?? id).join(', ')} and{' '}
            {archiveTarget.projectIds.length} project(s) before archiving.
          </Notice>
        ) : (
          <p className="muted">This item is not referenced by any profile or project.</p>
        )}
      </Dialog>

      <span className="sr-only" aria-live="polite">
        {filtered.length} item{filtered.length === 1 ? '' : 's'} shown
      </span>
    </section>
  );
}

function fieldErrorFrom(error: unknown, field: string): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const details = error.details as { field?: string; issues?: Array<{ path?: string; message?: string }> } | undefined;
  if (details?.issues) {
    const match = details.issues.find((issue) => issue.path === field || issue.path?.startsWith(`${field}.`));
    if (match?.message) return match.message;
  }
  if (details?.field === field) return friendlyErrorMessage(error);
  return undefined;
}

function ItemEditorDialog(props: {
  state: { mode: 'create' } | { mode: 'edit'; item: ItemDetail };
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const editing = props.state.mode === 'edit' ? props.state.item : null;
  const [category, setCategory] = useState<ItemCategory>(editing?.category ?? 'config');
  const [slug, setSlug] = useState(editing?.slug ?? '');
  const [displayName, setDisplayName] = useState(editing?.displayName ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [configKey, setConfigKey] = useState(editing?.configKey ?? '');
  const [valueText, setValueText] = useState(
    editing?.category === 'config' ? JSON.stringify(editing.content.value ?? null, null, 2) : '{\n  \n}',
  );
  const [body, setBody] = useState(editing?.category === 'context' ? String(editing.content.body ?? '') : '');
  const [agentContent, setAgentContent] = useState(editing?.category === 'agent' ? String(editing.content.content ?? '') : '');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});

  const parsedJson = useMemo(() => {
    if (category !== 'config') return { value: undefined as unknown, error: null as string | null };
    try {
      return { value: JSON.parse(valueText) as unknown, error: null };
    } catch (err) {
      return { value: undefined as unknown, error: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  }, [category, valueText]);

  const keyError = category === 'config' ? validateConfigKey(configKey) : null;
  const slugError =
    !editing && slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? 'Use lower-case letters, digits, and single hyphens.' : null;

  const previewEntry = useMemo(() => {
    if (category !== 'config' || parsedJson.error !== null || keyError) return '';
    return JSON.stringify({ [configKey]: parsedJson.value }, null, 2);
  }, [category, parsedJson, keyError, configKey]);

  async function handleSave() {
    setError(null);
    const fields: Record<string, string> = {};
    if (!displayName.trim()) fields.displayName = 'Display name is required.';
    if (!editing && !slug.trim()) fields.slug = 'Slug is required.';
    if (slugError) fields.slug = slugError;
    if (category === 'config') {
      if (keyError) fields.configKey = keyError;
      if (parsedJson.error) fields.value = `Invalid JSON: ${parsedJson.error}`;
    }
    if (Object.keys(fields).length > 0) {
      setLocalErrors(fields);
      return;
    }
    setLocalErrors({});
    setBusy(true);
    try {
      if (editing) {
        const payload: Record<string, unknown> = {
          expectedToken: editing.token,
          displayName: displayName.trim(),
          description: description.trim() || undefined,
        };
        if (editing.category === 'config') {
          payload.configKey = configKey;
          payload.value = parsedJson.value;
        } else if (editing.category === 'context') {
          payload.body = body;
        } else if (editing.category === 'agent') {
          payload.content = agentContent;
        }
        const updated = await api.updateItem(editing.id, payload);
        const affected: string[] = [];
        try {
          for (const project of await api.listProjects()) {
            const state = await api.getProjectState(project.id);
            const ref = state.refStates.find((r) => r.itemId === editing.id);
            if (ref) affected.push(project.name);
          }
        } catch {
          // Pending update summary is informational; save already succeeded.
        }
        props.onSaved(
          `Saved "${updated.displayName}" as version ${updated.latestVersionNumber}.${
            affected.length > 0 ? ` Affected project(s): ${affected.join(', ')}.` : ' No project currently references this item.'
          }`,
        );
      } else {
        const payload: Record<string, unknown> = {
          category,
          slug: slug.trim(),
          displayName: displayName.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
        };
        if (category === 'config') {
          payload.configKey = configKey;
          payload.value = parsedJson.value;
        } else if (category === 'context') {
          payload.body = body;
        } else if (category === 'agent') {
          payload.content = agentContent;
        }
        const created = await api.createItem(payload);
        props.onSaved(`Created "${created.displayName}" (version 1). It starts unattached until you enable it in a profile or project.`);
      }
    } catch (err) {
      setError(err);
      setLocalErrors({
        displayName: fieldErrorFrom(err, 'displayName') ?? '',
        slug: fieldErrorFrom(err, 'slug') ?? '',
        configKey: fieldErrorFrom(err, 'configKey') ?? '',
        value: fieldErrorFrom(err, 'value') ?? '',
        body: fieldErrorFrom(err, 'body') ?? '',
        content: fieldErrorFrom(err, 'content') ?? '',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      wide
      title={editing ? `Edit ${editing.displayName}` : 'Create library item'}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Discard</Button>
          <Button variant="primary" busy={busy} onClick={() => void handleSave()}>
            {editing ? 'Save new version' : 'Create item'}
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      <div className="form-grid">
        <Field label="Category" required>
          <select
            value={category}
            disabled={Boolean(editing)}
            onChange={(event) => setCategory(event.target.value as ItemCategory)}
            aria-label="Item category"
          >
            <option value="config">Config block</option>
            <option value="context">Context document</option>
            <option value="agent">Agent file</option>
          </select>
        </Field>
        <Field label="Slug" required error={localErrors.slug ?? slugError ?? undefined} hint={editing ? 'Slugs are immutable after creation.' : 'Lower-case, stable identifier used for file paths.'}>
          <input
            type="text"
            value={slug}
            disabled={Boolean(editing)}
            onChange={(event) => setSlug(event.target.value)}
            autoComplete="off"
          />
        </Field>
        <Field label="Display name" required error={localErrors.displayName || undefined}>
          <input type="text" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
        </Field>
        <Field label="Description">
          <input type="text" value={description} onChange={(event) => setDescription(event.target.value)} />
        </Field>
      </div>

      {category === 'config' ? (
        <>
          <div className="form-grid">
            <Field
              label="Root config key"
              required
              error={localErrors.configKey || keyError || undefined}
              hint="One top-level key. The reserved key instructions is generated from Context documents."
            >
              <input type="text" value={configKey} onChange={(event) => setConfigKey(event.target.value)} aria-label="Root config key" />
            </Field>
          </div>
          <Field label="JSON value" required error={localErrors.value || (parsedJson.error ? `Invalid JSON: ${parsedJson.error}` : undefined)}>
            <textarea
              value={valueText}
              onChange={(event) => setValueText(event.target.value)}
              spellCheck={false}
              aria-label="JSON value"
              rows={10}
            />
          </Field>
          <div className="preview-block">
            <h3>Top-level entry preview</h3>
            {parsedJson.error ? (
              <p className="field-error">Fix the JSON syntax to see a preview.</p>
            ) : keyError ? (
              <p className="field-error">{keyError}</p>
            ) : (
              <HighlightedText text={previewEntry} className="diff-list" />
            )}
          </div>
        </>
      ) : null}

      {category === 'context' ? (
        <>
          <Field label="Markdown body" error={localErrors.body || undefined} hint="Use {{secret:name}} for a credential. Escape a literal with {{{{secret:name}}}}.">
            <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={12} aria-label="Context Markdown body" />
          </Field>
          <div className="preview-block">
            <h3>Placeholder preview</h3>
            <HighlightedText text={body} className="diff-list" />
          </div>
        </>
      ) : null}

      {category === 'agent' ? (
        <>
          <Field
            label="Agent Markdown with YAML frontmatter"
            error={localErrors.content || undefined}
            hint="Requires description; optional mode primary/subagent/all. Built-in agent names are reserved."
          >
            <textarea
              value={agentContent}
              onChange={(event) => setAgentContent(event.target.value)}
              rows={14}
              spellCheck={false}
              aria-label="Agent Markdown"
            />
          </Field>
          <div className="preview-block">
            <h3>Agent content preview</h3>
            <HighlightedText text={agentContent} className="diff-list" />
          </div>
        </>
      ) : null}
    </Dialog>
  );
}

function VersionHistoryDialog(props: { item: ItemSummary; onClose: () => void; onRestored: () => void }) {
  const [versions, setVersions] = useState<ItemVersionSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [itemDetail, setItemDetail] = useState<ItemDetail | null>(null);
  const [confirmVersion, setConfirmVersion] = useState<ItemVersionSummary | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function load() {
    try {
      const [list, detail] = await Promise.all([api.listItemVersions(props.item.id), api.getItem(props.item.id)]);
      setVersions(list);
      setItemDetail(detail);
    } catch (err) {
      setError(err);
    }
  }

  useEffect(() => {
    let active = true;
    Promise.all([api.listItemVersions(props.item.id), api.getItem(props.item.id)])
      .then(([list, detail]) => {
        if (!active) return;
        setVersions(list);
        setItemDetail(detail);
      })
      .catch((err) => {
        if (active) setError(err);
      });
    return () => {
      active = false;
    };
  }, [props.item.id]);

  async function restore(version: ItemVersionSummary) {
    if (!itemDetail) return;
    setRestoring(true);
    setError(null);
    try {
      const restored = await api.restoreItemVersion(props.item.id, {
        versionId: version.id,
        expectedToken: itemDetail.token,
      });
      const transitions: string[] = [];
      try {
        const projects = await api.listProjects();
        for (const project of projects) {
          const state = await api.getProjectState(project.id);
          const ref = state.refStates.find((r) => r.itemId === props.item.id);
          if (ref) {
            transitions.push(ref.pinned ? `${project.name} (pinned — unchanged)` : `${project.name} (unpinned — pending update / auto-apply)`);
          }
        }
      } catch {
        // Affected transition summary is informational.
      }
      setNotice(
        `Restored version ${version.versionNumber} as new latest version ${restored.latestVersionNumber}. Older versions remain immutable. ${
          transitions.length > 0 ? `Project transitions: ${transitions.join(', ')}.` : 'No project currently references this item.'
        }`,
      );
      setConfirmVersion(null);
      await load();
      props.onRestored();
    } catch (err) {
      setError(err);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Dialog open wide title={`History — ${props.item.displayName}`} onClose={props.onClose} footer={<Button onClick={props.onClose}>Close</Button>}>
      {error ? <ErrorBanner error={error} /> : null}
      {notice ? (
        <Notice tone="good" title="Item restored">
          {notice}
        </Notice>
      ) : null}
      {!versions && !error ? <Spinner label="Loading versions" /> : null}
      {versions ? (
        <ul className="history-list">
          {versions.map((version) => {
            const isLatest = itemDetail?.latestVersionId === version.id;
            const canRestore = !isLatest && !itemDetail?.archivedAt;
            return (
              <li className="history-entry" key={version.id}>
                <div className="history-head">
                  <strong>Version {version.versionNumber}</strong>
                  <span className="muted small">{formatTime(version.createdAt)}</span>
                </div>
                <p className="muted small mono">Hash {version.contentHash.slice(0, 12)}…</p>
                <div className="inline-actions">
                  {version.restoredFrom ? <Badge tone="info">Restored from an earlier version</Badge> : null}
                  {isLatest ? <Badge tone="good">Latest</Badge> : null}
                  {canRestore && confirmVersion?.id !== version.id ? (
                    <Button onClick={() => setConfirmVersion(version)}>Restore version</Button>
                  ) : null}
                  {itemDetail?.archivedAt && !isLatest ? <Badge tone="warn">Archived — restore unavailable</Badge> : null}
                </div>
                {confirmVersion?.id === version.id ? (
                  <div className="notice notice-warn" role="region" aria-label="Confirm item version restore">
                    <p>
                      Restore version {version.versionNumber} as a new latest version? Older and newer versions stay immutable in history.
                      Unpinned project references become pending updates (or auto-apply); pinned references stay unchanged. Profiles follow the
                      item&apos;s new latest version when next applied.
                    </p>
                    <div className="inline-actions">
                      <Button onClick={() => setConfirmVersion(null)}>Cancel</Button>
                      <Button variant="primary" busy={restoring} onClick={() => void restore(version)}>
                        Confirm version restore
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {props.item.provenance ? (
        <p className="muted small">
          Provenance: {props.item.provenance.source}
          {props.item.provenance.originalName ? ` · ${props.item.provenance.originalName}` : ''}
          {props.item.provenance.commitSha ? ` · commit ${props.item.provenance.commitSha.slice(0, 10)}…` : ''}
        </p>
      ) : null}
    </Dialog>
  );
}
