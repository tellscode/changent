import { useEffect, useMemo, useState } from 'react';
import { ApiError, api, type CredentialSummary, type ProjectSummaryWithAvailability } from '../api';
import { Link } from '../router';
import { Badge, Button, Dialog, EmptyState, ErrorBanner, Field, Notice, Spinner } from '../ui';
import { formatTime } from '../format';

export function SecretsPage(props: {
  projects: ProjectSummaryWithAvailability[];
  vault: { status: 'available' | 'unavailable' };
}) {
  const initialFocus = new URLSearchParams(window.location.search).get('focus') ?? '';
  const [credentials, setCredentials] = useState<CredentialSummary[] | null>(null);
  const [vault, setVault] = useState(props.vault);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState(initialFocus);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'project'>('all');
  const [form, setForm] = useState<{ mode: 'add' | 'replace'; credential?: CredentialSummary } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CredentialSummary | null>(null);

  async function load() {
    try {
      const result = await api.listSecrets();
      setCredentials(result.credentials);
      setVault(result.vault);
      setError(null);
    } catch (err) {
      setError(err);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (credentials ?? []).filter((cred) => {
      if (scopeFilter !== 'all' && cred.scope !== scopeFilter) return false;
      return !q || cred.name.toLowerCase().includes(q);
    });
  }, [credentials, query, scopeFilter]);

  function projectName(id: string | null): string {
    if (!id) return '';
    return props.projects.find((p) => p.id === id)?.name ?? id;
  }

  return (
    <section className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Secrets</p>
          <h1>Write-only credentials</h1>
          <p className="lede">
            Credential values are encrypted at rest by the host master key and never shown again after submission. Items reference them
            with <code>{'{{secret:name}}'}</code> placeholders.
          </p>
        </div>
        <div className="inline-actions">
          <Badge tone={vault.status === 'available' ? 'good' : 'bad'}>Vault {vault.status === 'available' ? 'available' : 'unavailable'}</Badge>
          <Button variant="primary" disabled={vault.status !== 'available'} onClick={() => setForm({ mode: 'add' })}>
            Add credential
          </Button>
        </div>
      </header>

      {vault.status === 'unavailable' ? (
        <Notice tone="bad" title="Credential vault unavailable">
          <p>
            The master key is missing, unreadable, or stored credential data failed its integrity check. Non-secret features still work, but
            credential resolution and applies that need credentials are blocked.
          </p>
          <p>
            Remediation: verify the host-generated key exists at <code>.secrets/master.key</code> (32 random bytes, mode 0600), then run{' '}
            <code>make restart</code>. Stored values cannot be recovered if the original key was lost; clear and re-add credentials to
            start over.
          </p>
        </Notice>
      ) : null}
      {error ? <ErrorBanner error={error} onRetry={() => void load()} /> : null}
      {notice ? (
        <Notice tone="good" title="Secrets updated">
          {notice}
        </Notice>
      ) : null}
      {initialFocus && credentials && !credentials.some((c) => c.name === initialFocus) ? (
        <Notice tone="warn" title={`Missing credential: ${initialFocus}`}>
          No credential named <code>{initialFocus}</code> exists yet. Add it below to resolve references in items and projects.
        </Notice>
      ) : null}

      <div className="panel">
        <div className="row">
          <Field label="Filter credentials">
            <input
              type="search"
              value={query}
              placeholder="Filter by credential name…"
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Filter credentials"
            />
          </Field>
        </div>
        <div className="pill-filter" role="group" aria-label="Filter by scope">
          {(
            [
              ['all', 'All scopes'],
              ['global', 'Global'],
              ['project', 'Per-project overrides'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`btn btn-sm${scopeFilter === value ? ' selected' : ''}`}
              onClick={() => setScopeFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {!credentials && !error ? <Spinner label="Loading credentials" /> : null}
      {credentials && credentials.length === 0 ? (
        <EmptyState
          title="No credentials stored"
          action={
            <Button variant="primary" disabled={vault.status !== 'available'} onClick={() => setForm({ mode: 'add' })}>
              Add first credential
            </Button>
          }
        >
          Add a global credential or a per-project override. Values are write-only and never appear in API responses, URLs, or browser
          storage.
        </EmptyState>
      ) : null}
      {credentials && credentials.length > 0 && filtered.length === 0 ? (
        <EmptyState title="No credentials match these filters">Adjust the name filter or scope selection.</EmptyState>
      ) : null}

      {filtered.length > 0 ? (
        <div className="card-grid">
          {filtered.map((cred) => (
            <article className="card credential-card" key={`${cred.scope}-${cred.projectId ?? 'global'}-${cred.name}`}>
              <div className="card-title-row">
                <h2 className="mono">{cred.name}</h2>
                <Badge tone={cred.scope === 'global' ? 'info' : 'warn'}>
                  {cred.scope === 'global' ? 'Global' : `Project override · ${projectName(cred.projectId)}`}
                </Badge>
              </div>
              <p className="muted small">Updated {formatTime(cred.updatedAt)}</p>
              <div className="usage-block">
                <strong>Used by items:</strong>{' '}
                {cred.usage.items.length === 0 ? (
                  <span className="muted small">None</span>
                ) : (
                  <ul className="simple-list usage-list">
                    {cred.usage.items.map((item) => (
                      <li key={item.id}>
                        <Link to="/library">{item.displayName}</Link>
                        <Badge>{item.category}</Badge>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="usage-block">
                <strong>Used by projects:</strong>{' '}
                {cred.usage.projects.length === 0 ? (
                  <span className="muted small">None</span>
                ) : (
                  <span className="inline-actions">
                    {cred.usage.projects.map((pid) => (
                      <Link key={pid} to={`/projects/${encodeURIComponent(pid)}/current`}>
                        {projectName(pid)}
                      </Link>
                    ))}
                  </span>
                )}
              </div>
              <div className="card-actions">
                <Button
                  disabled={vault.status !== 'available'}
                  onClick={() => setForm({ mode: 'replace', credential: cred })}
                >
                  Replace value
                </Button>
                <Button variant="danger" disabled={vault.status !== 'available'} onClick={() => setDeleteTarget(cred)}>
                  Delete
                </Button>
              </div>
            </article>
          ))}
        </div>
      ) : null}

      {form ? (
        <CredentialFormDialog
          form={form}
          projects={props.projects}
          prefillName={form.mode === 'add' ? initialFocus : undefined}
          onClose={() => setForm(null)}
          onSaved={async (message) => {
            setForm(null);
            setNotice(message);
            await load();
          }}
        />
      ) : null}
      {deleteTarget ? (
        <DeleteCredentialDialog
          credential={deleteTarget}
          projects={props.projects}
          onClose={() => setDeleteTarget(null)}
          onDeleted={async (message) => {
            setDeleteTarget(null);
            setNotice(message);
            await load();
          }}
        />
      ) : null}
    </section>
  );
}

function CredentialFormDialog(props: {
  form: { mode: 'add' | 'replace'; credential?: CredentialSummary };
  projects: ProjectSummaryWithAvailability[];
  prefillName?: string;
  onClose: () => void;
  onSaved: (message: string) => Promise<void> | void;
}) {
  const existing = props.form.credential;
  const adding = props.form.mode === 'add';
  const [name, setName] = useState(existing?.name ?? props.prefillName ?? '');
  const [value, setValue] = useState('');
  const [scope, setScope] = useState<'global' | 'project'>(existing?.scope ?? 'global');
  const [projectId, setProjectId] = useState(existing?.projectId ?? props.projects[0]?.id ?? '');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    const submittedValue = value;
    setValue('');
    setError(null);
    if (!name.trim()) {
      setError(new ApiError('validation_failed', 'Credential name is required.', 400));
      return;
    }
    if (!submittedValue) {
      setError(new ApiError('validation_failed', 'Credential value is required.', 400));
      return;
    }
    if (scope === 'project' && !projectId) {
      setError(new ApiError('validation_failed', 'Choose a project for the override.', 400));
      return;
    }
    setBusy(true);
    try {
      await api.setSecret({
        name: name.trim(),
        value: submittedValue,
        scope,
        ...(scope === 'project' ? { projectId } : {}),
      });
      await props.onSaved(
        `Saved credential "${name.trim()}" (${scope === 'project' ? `project override for ${projectId}` : 'global'}). The value is write-only and was cleared from the form.`,
      );
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={adding ? 'Add credential' : `Replace value — ${existing?.name}`}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            {adding ? 'Save credential' : 'Replace value'}
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      {adding ? (
        <Field label="Credential name" required hint="Starts with a letter; letters, digits, _, . or -. Case-sensitive.">
          <input
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
            aria-label="Credential name"
          />
        </Field>
      ) : null}
      <Field label="Credential value (write-only)" required hint="Uses a password-style field and is cleared after submit. Values are never shown again.">
        <input
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          autoComplete="new-password"
          aria-label="Credential value"
        />
      </Field>
      {adding ? (
        <>
          <Field label="Scope" required>
            <select value={scope} onChange={(event) => setScope(event.target.value as 'global' | 'project')} aria-label="Credential scope">
              <option value="global">Global — available to every project unless overridden</option>
              <option value="project">Per-project override — takes precedence for one project</option>
            </select>
          </Field>
          {scope === 'project' ? (
            <Field label="Project override target" required>
              <select value={projectId} onChange={(event) => setProjectId(event.target.value)} aria-label="Project override target">
                {props.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
        </>
      ) : (
        <p className="muted small">
          Scope: {existing?.scope === 'project' ? `project override for ${existing?.projectId}` : 'global'}. Replacing creates a fresh
          nonce and may trigger auto-apply for affected projects.
        </p>
      )}
    </Dialog>
  );
}

function DeleteCredentialDialog(props: {
  credential: CredentialSummary;
  projects: ProjectSummaryWithAvailability[];
  onClose: () => void;
  onDeleted: (message: string) => Promise<void> | void;
}) {
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const cred = props.credential;

  async function confirmDelete() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.deleteSecret(cred.name, cred.scope, cred.projectId ?? undefined);
      const usageNote =
        result.usage.items.length + result.usage.projects.length > 0
          ? ` ${result.usage.items.length} item(s) and ${result.usage.projects.length} project(s) referenced it; unresolved-reference warnings are now visible.`
          : '';
      await props.onDeleted(`Deleted credential "${cred.name}".${usageNote}`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={`Delete credential "${cred.name}"?`}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void confirmDelete()}>
            Delete credential
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      <p>
        Deleting a credential removes its encrypted value. Any item or project using it will become unresolved and applies needing it will
        be blocked until a new value is added.
      </p>
      {cred.usage.items.length + cred.usage.projects.length > 0 ? (
        <Notice tone="warn" title="In use">
          <p>Items using {cred.name}: {cred.usage.items.map((i) => i.displayName).join(', ') || 'none'}</p>
          <p>
            Projects referencing those items:{' '}
            {cred.usage.projects.map((id) => props.projects.find((p) => p.id === id)?.name ?? id).join(', ') || 'none'}
          </p>
        </Notice>
      ) : (
        <p className="muted">No items or projects currently reference this credential.</p>
      )}
    </Dialog>
  );
}
