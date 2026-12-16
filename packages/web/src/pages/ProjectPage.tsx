import { useEffect, useState } from 'react';
import { api, type ApplyStatus, type ProfileSummary, type ProjectState, type ProjectSummaryWithAvailability } from '../api';
import { navigate, type Route } from '../router';
import { Badge, ErrorBanner, Spinner } from '../ui';
import { statusLabel } from '../format';

export function ProjectPage(props: {
  route: Extract<Route, { name: 'project-current' | 'project-profile' | 'project-history' }>;
  projects: ProjectSummaryWithAvailability[];
  statuses: Record<string, ApplyStatus>;
  onProjectsChanged: () => void;
  onRefreshShell: () => void;
}) {
  const { route } = props;
  const project = props.projects.find((p) => p.id === route.projectId);
  const [state, setState] = useState<ProjectState | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[] | null>(null);
  const [status, setStatus] = useState<ApplyStatus | null>(props.statuses[route.projectId] ?? null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    setError(null);
    setState(null);
    setProfiles(null);
    Promise.all([api.getProjectState(route.projectId), api.listProfiles(), api.applyStatus(route.projectId)])
      .then(([nextState, nextProfiles, nextStatus]) => {
        if (!active) return;
        setState(nextState);
        setProfiles(nextProfiles);
        setStatus(nextStatus);
      })
      .catch((err) => {
        if (active) setError(err);
      });
    return () => {
      active = false;
    };
  }, [route.projectId, route.name, route.name === 'project-profile' ? route.profileId : '', props.statuses]);

  if (!project) {
    return <ErrorBanner error={new Error('This project is not authorized in the current runtime manifest.')} />;
  }

  return (
    <section className="page project-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Project workspace</p>
          <h1>{project.name}</h1>
          <p className="muted mono small">{project.containerTargetPath}</p>
        </div>
        {status ? (
          <Badge tone={status.state === 'applied' ? 'good' : status.state === 'pending' ? 'warn' : 'bad'}>
            {statusLabel(status.state)}
          </Badge>
        ) : null}
      </header>
      {!project.available ? (
        <div className="notice notice-bad" role="alert">
          Target unavailable: {project.unavailableReason ?? 'the host mount is missing.'}
        </div>
      ) : null}
      {error ? <ErrorBanner error={error} onRetry={() => window.location.reload()} /> : null}
      {!state || !profiles ? (
        <Spinner label="Loading project state" />
      ) : (
        <>
          <nav className="tab-strip" aria-label="Project tabs">
            <button
              type="button"
              className={`tab${route.name === 'project-current' ? ' active' : ''}`}
              aria-current={route.name === 'project-current' ? 'page' : undefined}
              onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}/current`)}
            >
              Current
            </button>
            {profiles.map((profile) => (
              <button
                key={profile.id}
                type="button"
                className={`tab${route.name === 'project-profile' && route.profileId === profile.id ? ' active' : ''}`}
                aria-current={route.name === 'project-profile' && route.profileId === profile.id ? 'page' : undefined}
                onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}/profile/${encodeURIComponent(profile.id)}`)}
              >
                {profile.name}
              </button>
            ))}
            <button
              type="button"
              className={`tab tab-link${route.name === 'project-history' ? ' active' : ''}`}
              onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}/history`)}
            >
              History
            </button>
          </nav>
          <div className="panel">
            <p className="muted">
              Current selection: {state.current.refs.length} enabled item(s).{' '}
              {state.headless ? 'Headless — not saved as a profile.' : `Matches profile ${state.matchedProfileName}.`}
            </p>
          </div>
        </>
      )}
    </section>
  );
}
