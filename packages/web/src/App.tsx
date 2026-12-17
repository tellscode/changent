import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiError,
  api,
  friendlyErrorMessage,
  type ApplyStatus,
  type BootstrapResponse,
  type ProjectSummaryWithAvailability,
} from './api';
import { Link, navigate, routeHref, useRoute } from './router';
import { Badge, Button, Dialog, ErrorBanner, ErrorBoundary, Spinner } from './ui';
import { LibraryPage } from './pages/LibraryPage';
import { ProjectPage } from './pages/ProjectPage';
import { SecretsPage } from './pages/SecretsPage';
import { AccessPage } from './pages/AccessPage';
import { statusLabel } from './format';

interface ShellData {
  bootstrap: BootstrapResponse;
  projects: ProjectSummaryWithAvailability[];
  statuses: Record<string, ApplyStatus>;
}

const NAV = [
  { name: 'projects' as const, label: 'Projects' },
  { name: 'library' as const, label: 'Library' },
  { name: 'secrets' as const, label: 'Secrets' },
  { name: 'access' as const, label: 'Access & Help' },
];

export function App() {
  const route = useRoute();
  const [data, setData] = useState<ShellData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [aboutOpen, setAboutOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const bootstrap = await api.bootstrap();
      const projects = await api.listProjects();
      const statusEntries = await Promise.all(
        projects.map(async (project) => {
          try {
            return [project.id, await api.applyStatus(project.id)] as const;
          } catch (err) {
            if (err instanceof ApiError) {
              return [
                project.id,
                {
                  projectId: project.id,
                  state: 'blocked' as const,
                  code: err.code,
                  message: friendlyErrorMessage(err),
                  pendingChanges: true,
                  lastSnapshotId: null,
                  lastAppliedAt: null,
                },
              ] as const;
            }
            throw err;
          }
        }),
      );
      setData({ bootstrap, projects, statuses: Object.fromEntries(statusEntries) });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!data) return;
    if (route.name === 'home' || (route.name === 'projects' && route.name === 'projects')) {
      if (route.name === 'home') {
        if (data.projects.length > 0) {
          navigate(`/projects/${encodeURIComponent(data.projects[0]!.id)}/current`, true);
        } else {
          navigate('/projects', true);
        }
      }
    }
  }, [route, data]);

  const selectedProjectId =
    route.name === 'project-current' || route.name === 'project-profile' || route.name === 'project-history'
      ? route.projectId
      : data?.projects.find((p) => p.id === data.bootstrap.projects[0]?.id)?.id ?? null;

  const globalSummary = useMemo(() => {
    if (!data) return null;
    const unavailable = data.projects.filter((p) => !p.available).length;
    const pending = Object.values(data.statuses).filter((s) => s.state === 'pending' || s.state === 'drifted').length;
    const blocked = Object.values(data.statuses).filter((s) => s.state === 'blocked' || s.state === 'recovery_required' || s.state === 'target_unavailable').length;
    return { unavailable, pending, blocked };
  }, [data]);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <header className="topbar">
        <div className="brand">
          <Link to="/projects" className="brand-link" aria-label="Changent home">
            <span className="brand-mark" aria-hidden="true">
              C
            </span>
            <span className="brand-name">Changent</span>
          </Link>
        </div>
        <nav className="main-nav" aria-label="Main navigation">
          {NAV.map((item) => {
            const active =
              (item.name === 'projects' && (route.name === 'projects' || route.name.startsWith('project-'))) ||
              route.name === item.name;
            return (
              <Link
                key={item.name}
                to={routeHref({ name: item.name })}
                className={`nav-link${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
        <div className="topbar-tools">
          {data && data.projects.length > 0 ? (
            <label className="project-switcher">
              <span className="sr-only">Selected project</span>
              <select
                aria-label="Project switcher"
                value={selectedProjectId ?? ''}
                onChange={(event) => {
                  const id = event.target.value;
                  if (id) navigate(`/projects/${encodeURIComponent(id)}/current`);
                }}
              >
                {data.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                    {project.available ? '' : ' — unavailable'}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <Button variant="ghost" onClick={() => setAboutOpen(true)} aria-label="Connection and status details">
            Status
          </Button>
        </div>
      </header>

      {data ? (
        <div className="status-strip" role="status" aria-label="Application status">
          <span className="status-item">
            Vault:{' '}
            <Badge tone={data.bootstrap.vault.status === 'available' ? 'good' : 'bad'}>
              {data.bootstrap.vault.status === 'available' ? 'Available' : 'Unavailable'}
            </Badge>
          </span>
          <span className="status-item">
            Targets:{' '}
            <Badge tone={globalSummary && globalSummary.unavailable > 0 ? 'bad' : 'good'}>
              {data.projects.length === 0
                ? 'None authorized'
                : globalSummary && globalSummary.unavailable > 0
                  ? `${data.projects.length - globalSummary.unavailable}/${data.projects.length} available`
                  : `${data.projects.length} available`}
            </Badge>
          </span>
          {globalSummary && globalSummary.pending > 0 ? (
            <span className="status-item">
              <Badge tone="warn">{globalSummary.pending} pending</Badge>
            </span>
          ) : null}
          {globalSummary && globalSummary.blocked > 0 ? (
            <span className="status-item">
              <Badge tone="bad">{globalSummary.blocked} blocked</Badge>
            </span>
          ) : null}
          <span className="status-item muted">OpenCode {data.bootstrap.opencodeVersion} · Changent {data.bootstrap.version}</span>
        </div>
      ) : null}

      <main id="main-content" className="page-container" tabIndex={-1}>
        {loading && !data ? (
          <div className="page-loading">
            <Spinner label="Loading Changent" />
          </div>
        ) : error && !data ? (
          <ErrorBanner error={error} onRetry={() => void load()} title="Unable to load Changent" />
        ) : data ? (
          <ErrorBoundary>
            {route.name === 'library' ? (
              <LibraryPage projects={data.projects} onChanged={() => void load()} />
            ) : route.name === 'secrets' ? (
              <SecretsPage projects={data.projects} vault={data.bootstrap.vault} />
            ) : route.name === 'access' ? (
              <AccessPage projects={data.projects} bootstrap={data.bootstrap} />
            ) : route.name === 'projects' ? (
              <ProjectsHome projects={data.projects} statuses={data.statuses} onRefresh={() => void load()} />
            ) : route.name === 'project-current' || route.name === 'project-profile' || route.name === 'project-history' ? (
              <ProjectPage
                route={route}
                projects={data.projects}
                statuses={data.statuses}
                onProjectsChanged={() => void load()}
                onRefreshShell={() => void load()}
              />
            ) : (
              <Spinner label="Opening workspace" />
            )}
          </ErrorBoundary>
        ) : null}
      </main>

      <Dialog
        open={aboutOpen}
        title="Connection and status"
        onClose={() => setAboutOpen(false)}
        footer={<Button onClick={() => setAboutOpen(false)}>Close</Button>}
      >
        {data ? (
          <dl className="details-list">
            <dt>Application</dt>
            <dd>Changent {data.bootstrap.version}</dd>
            <dt>Pinned OpenCode format</dt>
            <dd>{data.bootstrap.opencodeVersion}</dd>
            <dt>Credential vault</dt>
            <dd>
              <Badge tone={data.bootstrap.vault.status === 'available' ? 'good' : 'bad'}>
                {data.bootstrap.vault.status === 'available' ? 'Available' : 'Unavailable'}
              </Badge>
            </dd>
            <dt>Authorized projects</dt>
            <dd>{data.projects.length}</dd>
            <dt>Data boundary</dt>
            <dd>Files are written only to each project&apos;s mounted <code>.opencode/</code> directory.</dd>
            <dt>OpenCode reload</dt>
            <dd>Applying files does not reload an already-running OpenCode process or switch an active session&apos;s agent.</dd>
          </dl>
        ) : (
          <Spinner label="Loading status" />
        )}
      </Dialog>
    </div>
  );
}

function ProjectsHome(props: {
  projects: ProjectSummaryWithAvailability[];
  statuses: Record<string, ApplyStatus>;
  onRefresh: () => void;
}) {
  if (props.projects.length === 0) {
    return (
      <section className="page">
        <header className="page-header">
          <div>
            <p className="eyebrow">First run</p>
            <h1>Authorize your first project</h1>
            <p className="lede">Changent can manage project-scoped OpenCode configuration once a host project is authorized.</p>
          </div>
        </header>
        <div className="panel onboarding-panel">
          <h2>Add a project on the host</h2>
          <pre className="code-block">
            <code>{'make add-project NAME=my-project PROJECT_PATH=/absolute/path/to/project\nmake restart'}</code>
          </pre>
          <p>
            Then verify the mounts with <code>make authorized</code>. Authorization changes are host-owned and cannot be made from the
            application UI.
          </p>
        </div>
      </section>
    );
  }
  return (
    <section className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Projects</p>
          <h1>Project workspaces</h1>
          <p className="lede">Each authorized project keeps its own Current selection, applied state, and history.</p>
        </div>
        <Button onClick={props.onRefresh}>Refresh status</Button>
      </header>
      <div className="card-grid">
        {props.projects.map((project) => {
          const status = props.statuses[project.id];
          return (
            <article className="card project-card" key={project.id}>
              <div className="card-title-row">
                <h2>{project.name}</h2>
                <Badge tone={project.available ? 'good' : 'bad'}>{project.available ? 'Available' : 'Unavailable'}</Badge>
              </div>
              <p className="mono muted small">{project.containerTargetPath}</p>
              {!project.available ? <p className="muted">{project.unavailableReason ?? 'Target is missing or unavailable.'}</p> : null}
              {status ? (
                <p className="muted">
                  Apply state: <strong>{statusLabel(status.state)}</strong>
                </p>
              ) : null}
              <div className="card-actions">
                <Link to={`/projects/${encodeURIComponent(project.id)}/current`} className="btn btn-primary">
                  Open workspace
                </Link>
                <Link to={`/projects/${encodeURIComponent(project.id)}/history`} className="btn btn-secondary">
                  History
                </Link>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
