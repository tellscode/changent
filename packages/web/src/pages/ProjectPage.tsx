import { useCallback, useEffect, useState } from 'react';
import type { ItemCategory } from '@changent/shared';
import {
  ApiError,
  api,
  friendlyErrorMessage,
  type ApplyStatus,
  type DriftReport,
  type DriftResolutionResult,
  type ItemSummary,
  type ProfileApplyPreview,
  type ProfileSummary,
  type ProjectRefState,
  type ProjectState,
  type ProjectSummaryWithAvailability,
} from '../api';
import { Link, navigate, type Route } from '../router';
import { Badge, Button, Dialog, ErrorBanner, Field, Notice, Spinner } from '../ui';
import { makeIdempotencyKey, statusLabel } from '../format';
import { ProjectHistoryView } from './ProjectHistoryView';
import { ProfileHistoryDialog } from '../components/ProfileHistoryDialog';

const CATEGORIES: ItemCategory[] = ['config', 'context', 'skill', 'agent'];
const CATEGORY_LABEL: Record<ItemCategory, string> = {
  config: 'Config',
  context: 'Context',
  skill: 'Skills',
  agent: 'Agents',
};

export interface BlockerDetails {
  conflicts: Array<{ key: string; blocks: Array<{ itemId: string; slug: string; displayName?: string }> }>;
  missing: string[];
  issues: Array<{ code?: string; message?: string; itemId?: string; slug?: string; name?: string; key?: string }>;
}

export function parseBlockers(status: ApplyStatus | null): BlockerDetails {
  const empty: BlockerDetails = { conflicts: [], missing: [], issues: [] };
  if (!status || !status.details || typeof status.details !== 'object') return empty;
  const details = status.details as {
    conflicts?: BlockerDetails['conflicts'];
    missing?: string[];
    issues?: BlockerDetails['issues'];
  };
  return {
    conflicts: Array.isArray(details.conflicts) ? details.conflicts : [],
    missing: Array.isArray(details.missing) ? details.missing : [],
    issues: Array.isArray(details.issues) ? details.issues : [],
  };
}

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
  const [items, setItems] = useState<ItemSummary[] | null>(null);
  const [status, setStatus] = useState<ApplyStatus | null>(props.statuses[route.projectId] ?? null);
  const [drift, setDrift] = useState<DriftReport | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [saveProfileOpen, setSaveProfileOpen] = useState(false);
  const [driftDialogOpen, setDriftDialogOpen] = useState(false);
  const [profileAction, setProfileAction] = useState<
    { type: 'new' } | { type: 'rename' | 'clone' | 'archive'; profile: ProfileSummary } | null
  >(null);
  const [selectedProfileView, setSelectedProfileView] = useState<{
    profile: ProfileSummary;
    sections: Record<string, { active: ItemSummary[]; inactive: ItemSummary[] }>;
  } | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextState, nextProfiles, library, nextStatus, nextDrift] = await Promise.all([
        api.getProjectState(route.projectId),
        api.listProfiles(),
        api.listItems({ limit: 200 }),
        api.applyStatus(route.projectId),
        api.getDrift(route.projectId).catch(() => null),
      ]);
      setState(nextState);
      setProfiles(nextProfiles);
      setItems(library.items);
      setStatus(nextStatus);
      setDrift(nextDrift);
      setError(null);
      if (route.name === 'project-profile') {
        try {
          const view = await api.getProfile(route.profileId);
          setSelectedProfileView({ profile: view.profile, sections: view.sections });
        } catch {
          setSelectedProfileView(null);
        }
      } else {
        setSelectedProfileView(null);
      }
    } catch (err) {
      setError(err);
    }
  }, [route]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (status?.state === 'pending' && state?.autoApply && !applying) {
      // Auto-apply route calls wait for completion; polling status after user actions is handled by actions.
    }
  }, [status, state, applying]);

  if (!project) {
    return <ErrorBanner error={new Error('This project is not authorized in the current runtime manifest.')} />;
  }

  const blockers = parseBlockers(status);
  const conflictItemIds = new Set<string>(blockers.conflicts.flatMap((c) => c.blocks.map((b) => b.itemId)));
  const missingSets = new Map<string, Set<string>>();
  const addMissing = (itemId: string, name: string) => {
    const set = missingSets.get(itemId) ?? new Set<string>();
    set.add(name);
    missingSets.set(itemId, set);
  };
  for (const issue of blockers.issues) {
    if (issue.code === 'secret_missing' && issue.itemId && issue.name) addMissing(issue.itemId, issue.name);
  }
  for (const name of blockers.missing) {
    for (const issue of blockers.issues) {
      if (issue.code === 'secret_missing' && issue.name === name && issue.itemId) addMissing(issue.itemId, name);
    }
  }
  const missingByItem = new Map<string, string[]>();
  for (const [itemId, names] of missingSets) missingByItem.set(itemId, [...names].sort());

  async function refreshAll() {
    await load();
    props.onProjectsChanged();
  }

  async function handleToggle(item: ItemSummary, enabled: boolean) {
    if (!state) return;
    setBusy(item.id);
    setError(null);
    setNotice(null);
    try {
      await api.toggleCurrentItem(props.route.projectId, { expectedToken: state.token, itemId: item.id, enabled });
      await refreshAll();
    } catch (err) {
      await load();
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function handleUpdateToLatest(ref: ProjectRefState) {
    if (!state) return;
    setBusy(ref.itemId);
    setError(null);
    try {
      await api.updateToLatest(props.route.projectId, state.token, ref.itemId);
      await refreshAll();
    } catch (err) {
      await load();
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function handleApply() {
    if (!state) return;
    setApplying(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.applyProject(props.route.projectId, {}, makeIdempotencyKey('apply'));
      await refreshAll();
      setNotice(
        `Files applied to disk (snapshot ${result.snapshot.id.slice(0, 12)}…). Restart or reload OpenCode, or start a new session, to pick up the changes. An already-running OpenCode session is not reloaded or switched automatically.`,
      );
    } catch (err) {
      await load();
      setError(err);
    } finally {
      setApplying(false);
    }
  }

  async function handleAutoApply(enabled: boolean) {
    if (!state) return;
    setBusy('auto-apply');
    setError(null);
    setNotice(null);
    setState((previous) => (previous ? { ...previous, autoApply: enabled } : previous));
    try {
      await api.setAutoApply(props.route.projectId, { expectedToken: state.token, autoApply: enabled });
      await refreshAll();
      const nextStatus = await api.applyStatus(props.route.projectId);
      if (enabled && nextStatus.state === 'applied') {
        setNotice(
          'Auto-apply is on and applied pending changes to disk. Restart or reload OpenCode (or start a new session) to pick them up; running sessions are not changed automatically.',
        );
      } else if (enabled && nextStatus.state === 'blocked') {
        setNotice('Auto-apply is on, but pending changes are blocked. Review the reason shown above.');
      }
    } catch (err) {
      await load();
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const applyDisabledReason = applying
    ? 'Applying…'
    : !status
      ? 'Loading apply status…'
      : status.state === 'applied'
        ? 'No changes are pending — files are up to date.'
        : status.state === 'pending' && !status.pendingChanges
          ? 'No changes are pending — files are up to date.'
          : status.state === 'blocked'
          ? 'Resolve the blocked reason before applying.'
          : status.state === 'drifted'
            ? 'Resolve external changes before applying.'
            : status.state === 'target_unavailable'
              ? 'Project target is unavailable.'
              : status.state === 'recovery_required'
                ? 'Recovery is required before applying.'
                : null;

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
            {applying ? 'Applying' : statusLabel(status.state)}
          </Badge>
        ) : null}
      </header>

      {!project.available ? (
        <Notice tone="bad" title="Target unavailable">
          {project.unavailableReason ?? 'The host mount is missing or unavailable. Applying is blocked until the host target exists.'}
        </Notice>
      ) : null}
      {error ? <ErrorBanner error={error} onRetry={() => void load()} /> : null}
      {notice ? (
        <Notice tone="good" title="Apply status">
          {notice}
        </Notice>
      ) : null}

      <nav className="tab-strip" aria-label="Project tabs">
        <button
          type="button"
          className={`tab${route.name === 'project-current' ? ' active' : ''}`}
          aria-current={route.name === 'project-current' ? 'page' : undefined}
          onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}/current`)}
        >
          Current
        </button>
        {(profiles ?? []).map((profile) => (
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
        <button type="button" className="tab tab-new" onClick={() => setProfileAction({ type: 'new' })}>
          + New profile
        </button>
        <button
          type="button"
          className={`tab tab-link${route.name === 'project-history' ? ' active' : ''}`}
          onClick={() => navigate(`/projects/${encodeURIComponent(project.id)}/history`)}
        >
          History
        </button>
      </nav>

      {!state || !profiles || !items ? (
        <Spinner label="Loading project state" />
      ) : route.name === 'project-current' ? (
        <CurrentWorkspace
          project={project}
          state={state}
          status={status}
          items={items}
          blockers={blockers}
          conflictItemIds={conflictItemIds}
          missingByItem={missingByItem}
          busy={busy}
          applying={applying}
          applyDisabledReason={applyDisabledReason}
          onToggle={handleToggle}
          onUpdateToLatest={handleUpdateToLatest}
          onApply={() => void handleApply()}
          onAutoApply={(enabled) => void handleAutoApply(enabled)}
          onSaveAsProfile={() => setSaveProfileOpen(true)}
          onOpenDrift={() => setDriftDialogOpen(true)}
        />
      ) : route.name === 'project-profile' ? (
        selectedProfileView ? (
          <ProfileWorkspace
            project={{ ...project, name: project.name }}
            profileView={selectedProfileView}
            projectState={state}
            status={status}
            items={items}
            busy={busy}
            onToggleProfile={async (item, enabled) => {
              const profile = selectedProfileView.profile;
              setBusy(item.id);
              setError(null);
              try {
                await api.toggleProfileItem(profile.id, { expectedToken: profile.token, itemId: item.id, enabled });
                setNotice('Profile template updated. No project Current selection or applied files were changed.');
                await load();
                props.onProjectsChanged();
              } catch (err) {
                await load();
                setError(err);
              } finally {
                setBusy(null);
              }
            }}
            onRename={() => setProfileAction({ type: 'rename', profile: selectedProfileView.profile })}
            onClone={() => setProfileAction({ type: 'clone', profile: selectedProfileView.profile })}
            onArchive={() => setProfileAction({ type: 'archive', profile: selectedProfileView.profile })}
            onApplied={async (message) => {
              setNotice(message);
              await refreshAll();
            }}
            onError={(err) => setError(err)}
            onProfileRestored={async (message) => {
              setNotice(message);
              await refreshAll();
            }}
          />
        ) : (
          <Spinner label="Loading profile" />
        )
      ) : (
        <ProjectHistoryView
          projectId={project.id}
          state={state}
          status={status}
          onOpenDrift={() => setDriftDialogOpen(true)}
          onRestored={async (message) => {
            setNotice(message);
            await refreshAll();
          }}
        />
      )}

      {saveProfileOpen && state ? (
        <SaveProfileDialog
          projectId={project.id}
          expectedToken={state.token}
          onClose={() => setSaveProfileOpen(false)}
          onSaved={async (name) => {
            setSaveProfileOpen(false);
            setNotice(`Saved Current as profile "${name}". Existing projects are not changed.`);
            await refreshAll();
          }}
        />
      ) : null}

      {profileAction ? (
        <ProfileActionDialog
          action={profileAction}
          projectId={project.id}
          onClose={() => setProfileAction(null)}
          onCreated={async (profile) => {
            setProfileAction(null);
            setNotice(`Created profile "${profile.name}". Applying it to a project is an explicit action.`);
            await load();
            props.onProjectsChanged();
            navigate(`/projects/${encodeURIComponent(project.id)}/profile/${encodeURIComponent(profile.id)}`);
          }}
          onRenamed={async (profile) => {
            setProfileAction(null);
            setNotice(`Renamed profile to "${profile.name}".`);
            await load();
            props.onProjectsChanged();
          }}
          onCloned={async (profile) => {
            setProfileAction(null);
            setNotice(`Cloned profile as "${profile.name}".`);
            await load();
            props.onProjectsChanged();
            navigate(`/projects/${encodeURIComponent(project.id)}/profile/${encodeURIComponent(profile.id)}`);
          }}
          onArchived={async (profile) => {
            setProfileAction(null);
            setNotice(`Archived profile "${profile.name}". Project Current selections and files were not changed.`);
            navigate(`/projects/${encodeURIComponent(project.id)}/current`);
            await refreshAll();
          }}
        />
      ) : null}

      {driftDialogOpen && state ? (
        <DriftResolutionDialog
          projectId={project.id}
          drift={drift ?? { projectId: project.id, available: true, drifted: true, paths: [], entries: [] }}
          onClose={() => setDriftDialogOpen(false)}
          onResolved={async (result) => {
            setDriftDialogOpen(false);
            if (result.action === 'cancel' || result.action === 'edit') {
              setNotice('Target files were left unchanged.');
            } else {
              setNotice(
                `External changes resolved (${result.action.replace(/_/g, ' ')}). Restart or reload OpenCode to pick up the file changes; running sessions are not changed automatically.`,
              );
            }
            await refreshAll();
          }}
        />
      ) : null}
    </section>
  );
}

function CurrentWorkspace(props: {
  project: ProjectSummaryWithAvailability;
  state: ProjectState;
  status: ApplyStatus | null;
  items: ItemSummary[];
  blockers: BlockerDetails;
  conflictItemIds: Set<string>;
  missingByItem: Map<string, string[]>;
  busy: string | null;
  applying: boolean;
  applyDisabledReason: string | null;
  onToggle: (item: ItemSummary, enabled: boolean) => void;
  onUpdateToLatest: (ref: ProjectRefState) => void;
  onApply: () => void;
  onAutoApply: (enabled: boolean) => void;
  onSaveAsProfile: () => void;
  onOpenDrift: () => void;
}) {
  const { state, status, items } = props;
  const refById = new Map(state.refStates.map((ref) => [ref.itemId, ref]));
  const activeItems = items.filter((item) => refById.has(item.id));

  return (
    <div className="project-workspace">
      <div className="panel workspace-summary">
        <div className="inline-actions">
          {state.headless ? (
            <Badge tone="warn">Headless — no saved profile matches Current</Badge>
          ) : (
            <Badge tone="good">Matches profile: {state.matchedProfileName}</Badge>
          )}
          <span className="muted small">
            {state.current.refs.length} enabled · {state.pinnedCount} pinned · {state.pendingUpdateCount} pending update(s)
          </span>
          <Button onClick={props.onSaveAsProfile}>Save Current as profile</Button>
        </div>
        {status?.state === 'drifted' ? (
          <Notice tone="bad" title="External changes detected">
            Managed files were changed on disk
            {Array.isArray((status.details as { paths?: string[] } | undefined)?.paths)
              ? `: ${((status.details as { paths?: string[] }).paths ?? []).join(', ')}`
              : '.'}{' '}
            <Button onClick={props.onOpenDrift}>Resolve external changes</Button>
          </Notice>
        ) : null}
        {status?.state === 'blocked' ? (
          <Notice tone="bad" title="Apply blocked">
            <p>{friendlyErrorMessage(new ApiError(status.code ?? 'validation_failed', status.message ?? '', 409, status.details))}</p>
            {props.blockers.conflicts.length > 0 ? (
              <ul className="error-details">
                {props.blockers.conflicts.map((conflict) => (
                  <li key={conflict.key}>
                    Conflicting root key <code>{conflict.key}</code>:{' '}
                    {conflict.blocks.map((b) => `${b.displayName ?? b.slug} (${b.slug})`).join(', ')}
                  </li>
                ))}
              </ul>
            ) : null}
            {props.blockers.missing.length > 0 ? (
              <p>
                Missing credentials:{' '}
                {props.blockers.missing.map((name, index) => (
                  <span key={name}>
                    {index > 0 ? ', ' : ''}
                    <Link to={`/secrets?focus=${encodeURIComponent(name)}`}>{name}</Link>
                  </span>
                ))}{' '}
                — add them on the <Link to="/secrets">Secrets</Link> page.
              </p>
            ) : null}
          </Notice>
        ) : null}
        {status?.state === 'recovery_required' ? (
          <Notice tone="bad" title="Recovery required">
            {status.message ?? 'An unfinished apply journal could not be recovered automatically.'} Applying is blocked until recovery succeeds.
          </Notice>
        ) : null}
      </div>

      <div className="category-grid">
        {CATEGORIES.map((category) => (
          <CategorySection
            key={category}
            category={category}
            activeItems={activeItems.filter((item) => item.category === category)}
            inactiveItems={items.filter((item) => item.category === category && !refById.has(item.id))}
            refById={refById}
            conflictItemIds={props.conflictItemIds}
            missingByItem={props.missingByItem}
            busy={props.busy}
            onToggle={props.onToggle}
            onUpdateToLatest={props.onUpdateToLatest}
          />
        ))}
      </div>

      <div className="apply-bar" role="region" aria-label="Apply bar">
        <div className="grow">
          <div className="inline-actions">
            <strong>{props.applying ? 'Applying' : status ? statusLabel(status.state) : 'Loading'}</strong>
            {state.autoApply ? <Badge tone="info">Auto-apply on</Badge> : <Badge>Auto-apply off</Badge>}
          </div>
          {props.applyDisabledReason ? <p className="muted small apply-reason">{props.applyDisabledReason}</p> : null}
          <p className="muted small">
            Applying writes files to disk. OpenCode must be restarted or reloaded (or a new session started) to pick up changes; a running
            session is not reloaded or switched.
          </p>
        </div>
        <label className="switch-row">
          <input
            type="checkbox"
            role="switch"
            checked={state.autoApply}
            disabled={props.busy === 'auto-apply' || props.applying}
            onChange={(event) => props.onAutoApply(event.target.checked)}
            aria-label="Auto-apply"
          />
          Auto-apply
        </label>
        <Button
          variant="primary"
          busy={props.applying}
          disabled={Boolean(props.applyDisabledReason) || props.applying}
          title={props.applyDisabledReason ?? 'Apply Current to the project files'}
          onClick={props.onApply}
        >
          Apply
        </Button>
      </div>
    </div>
  );
}

function CategorySection(props: {
  category: ItemCategory;
  activeItems: ItemSummary[];
  inactiveItems: ItemSummary[];
  refById: Map<string, ProjectRefState>;
  conflictItemIds: Set<string>;
  missingByItem: Map<string, string[]>;
  busy: string | null;
  onToggle: (item: ItemSummary, enabled: boolean) => void;
  onUpdateToLatest?: (ref: ProjectRefState) => void;
}) {
  const [filter, setFilter] = useState('');
  const label = CATEGORY_LABEL[props.category];
  const q = filter.trim().toLowerCase();
  const matches = (item: ItemSummary) =>
    !q || item.displayName.toLowerCase().includes(q) || item.slug.toLowerCase().includes(q) || (item.description ?? '').toLowerCase().includes(q);
  const active = props.activeItems.filter(matches);
  const inactive = props.inactiveItems.filter(matches);

  return (
    <section className="category-section" aria-label={`${label} section`}>
      <div className="category-head">
        <h2>{label}</h2>
        <span className="muted small">
          {props.activeItems.length} active · {props.inactiveItems.length} inactive
        </span>
      </div>
      <Field label={`${label} filter`}>
        <input
          type="search"
          value={filter}
          placeholder={`Filter ${label.toLowerCase()}`}
          onChange={(event) => setFilter(event.target.value)}
          aria-label={`${label} filter`}
        />
      </Field>
      <div className="item-group">
        <h4>Active ({props.activeItems.length})</h4>
        {active.length === 0 ? (
          <p className="muted small">{props.activeItems.length === 0 ? 'No active items in this category.' : 'No active items match this filter.'}</p>
        ) : (
          active.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              active
              refState={props.refById.get(item.id)}
              conflict={props.conflictItemIds.has(item.id)}
              missingSecrets={props.missingByItem.get(item.id) ?? []}
              busy={props.busy === item.id}
              onToggle={props.onToggle}
              onUpdateToLatest={props.onUpdateToLatest}
            />
          ))
        )}
      </div>
      <div className="item-group">
        <h4>Inactive ({props.inactiveItems.length})</h4>
        {inactive.length === 0 ? (
          <p className="muted small">{props.inactiveItems.length === 0 ? 'All non-archived library items in this category are active.' : 'No inactive items match this filter.'}</p>
        ) : (
          inactive.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              active={false}
              conflict={false}
              missingSecrets={[]}
              busy={props.busy === item.id}
              onToggle={props.onToggle}
            />
          ))
        )}
      </div>
    </section>
  );
}

function ItemCard(props: {
  item: ItemSummary;
  active: boolean;
  refState?: ProjectRefState;
  conflict?: boolean;
  missingSecrets?: string[];
  busy: boolean;
  onToggle: (item: ItemSummary, enabled: boolean) => void;
  onUpdateToLatest?: (ref: ProjectRefState) => void;
}) {
  const { item, active, refState } = props;
  const summary =
    item.category === 'config'
      ? item.configKey
        ? `Root key: ${item.configKey}`
        : item.description
      : item.description;
  return (
    <article className={`item-card${active ? ' active' : ''}`}>
      <div className="item-card-head">
        <div>
          <div className="item-card-title">{item.displayName}</div>
          <div className="muted small">
            {summary ? `${summary} · ` : ''}
            <span className="mono">{item.slug}</span>
          </div>
        </div>
        <button
          type="button"
          className={`toggle${active ? ' on' : ''}`}
          aria-pressed={active}
          aria-label={`Toggle ${item.displayName}: ${active ? 'Enabled' : 'Disabled'}`}
          disabled={props.busy || Boolean(item.archivedAt)}
          onClick={() => props.onToggle(item, !active)}
        >
          {props.busy ? 'Saving…' : active ? 'Enabled' : 'Disabled'}
        </button>
      </div>
      <div className="item-badges">
        {item.unattached ? <Badge tone="warn">Unattached</Badge> : <Badge>Used by {item.referenceCount}</Badge>}
        {refState?.pinned ? <Badge tone="info">Pinned v{refState.versionId ? refState.versionId.slice(-6) : ''}</Badge> : null}
        {refState?.pendingUpdate ? <Badge tone="warn">Outdated — update pending</Badge> : null}
        {props.conflict ? <Badge tone="bad">Config key conflict</Badge> : null}
        {props.missingSecrets && props.missingSecrets.length > 0 ? (
          <Badge tone="bad" title={`Missing: ${props.missingSecrets.join(', ')}`}>
            Missing secret{props.missingSecrets.length > 1 ? 's' : ''}: {props.missingSecrets.join(', ')}
          </Badge>
        ) : null}
        {item.provenance.source !== 'authored' ? <Badge>{item.provenance.source}</Badge> : null}
        {item.archivedAt ? <Badge tone="warn">Archived</Badge> : null}
      </div>
      {refState?.pinned && props.onUpdateToLatest ? (
        <div className="inline-actions" style={{ marginTop: '0.35rem' }}>
          <Button variant="ghost" className="btn-sm" busy={props.busy} onClick={() => props.onUpdateToLatest!(refState)}>
            Update to latest
          </Button>
        </div>
      ) : null}
    </article>
  );
}

function ProfileWorkspace(props: {
  project: ProjectSummaryWithAvailability;
  profileView: {
    profile: ProfileSummary;
    sections: Record<string, { active: ItemSummary[]; inactive: ItemSummary[] }>;
  };
  projectState: ProjectState;
  status: ApplyStatus | null;
  items: ItemSummary[];
  busy: string | null;
  onToggleProfile: (item: ItemSummary, enabled: boolean) => Promise<void> | void;
  onRename: () => void;
  onClone: () => void;
  onArchive: () => void;
  onApplied: (message: string) => Promise<void> | void;
  onError: (error: unknown) => void;
  onProfileRestored: (message: string) => Promise<void> | void;
}) {
  const { profile } = props.profileView;
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preview, setPreview] = useState<ProfileApplyPreview | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<unknown>(null);

  async function applyWithConfirm(confirmReplace: boolean) {
    setActionBusy('apply');
    setApplyError(null);
    try {
      const result = await api.applyProfile(
        props.project.id,
        profile.id,
        { confirmReplace },
        makeIdempotencyKey('profile-apply'),
      );
      setConfirmOpen(false);
      setPreview(null);
      await props.onApplied(
        `Applied profile "${profile.name}" to project "${props.project.name}". Files were written to disk (snapshot ${result.snapshot.id.slice(0, 12)}…). Restart or reload OpenCode, or start a new session, to pick up the changes; an already-running session is not reloaded or switched.`,
      );
    } catch (err) {
      setConfirmOpen(false);
      setApplyError(err);
      props.onError(err);
    } finally {
      setActionBusy(null);
    }
  }

  async function startApply() {
    setActionBusy('preview');
    setApplyError(null);
    try {
      const nextPreview = await api.profileApplyPreview(props.project.id, profile.id);
      setPreview(nextPreview);
      if (nextPreview.requiresConfirmation) {
        setConfirmOpen(true);
      } else {
        await applyWithConfirm(false);
      }
    } catch (err) {
      setApplyError(err);
      props.onError(err);
    } finally {
      setActionBusy(null);
    }
  }

  const currentCount = Object.values<string[]>(preview?.currentEnabled ?? {}).reduce((sum, ids) => sum + ids.length, 0);
  const desiredCount = Object.values<string[]>(preview?.desiredEnabled ?? {}).reduce((sum, ids) => sum + ids.length, 0);

  return (
    <div className="project-workspace">
      <div className="panel workspace-summary">
        <div className="card-title-row">
          <div>
            <h2>{profile.name}</h2>
            {profile.description ? <p className="muted">{profile.description}</p> : null}
          </div>
          <div className="inline-actions">
            <Button onClick={() => setHistoryOpen(true)}>Profile history</Button>
            <Button onClick={props.onRename}>Rename</Button>
            <Button onClick={props.onClone}>Clone</Button>
            <Button variant="danger" onClick={props.onArchive}>
              Archive
            </Button>
          </div>
        </div>
        <Notice tone="info" title="Saved template — projects are unchanged">
          Editing this profile saves the template immediately. No project Current selection or applied files are changed until you choose
          Apply profile to project.
        </Notice>
        <div className="inline-actions">
          {props.projectState.headless ? (
            <Badge tone="warn">Project Current is Headless</Badge>
          ) : (
            <Badge tone="good">Project Current matches: {props.projectState.matchedProfileName}</Badge>
          )}
          <span className="muted small">
            {profile.revisionCount} revision{profile.revisionCount === 1 ? '' : 's'} · Project auto-apply:{' '}
            {props.projectState.autoApply ? 'On (for project Current changes only)' : 'Off'}
          </span>
        </div>
        {applyError ? <ErrorBanner error={applyError} /> : null}
      </div>

      <div className="category-grid">
        {CATEGORIES.map((category) => (
          <CategorySection
            key={category}
            category={category}
            activeItems={props.profileView.sections[category]?.active ?? []}
            inactiveItems={props.profileView.sections[category]?.inactive ?? []}
            refById={new Map()}
            conflictItemIds={new Set()}
            missingByItem={new Map()}
            busy={props.busy}
            onToggle={(item, enabled) => void props.onToggleProfile(item, enabled)}
          />
        ))}
      </div>

      <div className="apply-bar" role="region" aria-label="Profile apply bar">
        <div className="grow">
          <div className="inline-actions">
            <strong>Profile template</strong>
            <Badge>Project auto-apply: {props.projectState.autoApply ? 'On' : 'Off'}</Badge>
          </div>
          <p className="muted small">
            Apply profile to project validates the selection first, replaces this project&apos;s Current with the profile&apos;s latest-version
            item IDs, and applies immediately even when auto-apply is off. Applying writes files to disk; OpenCode must reload or restart.
          </p>
        </div>
        <Button variant="primary" busy={actionBusy === 'apply' || actionBusy === 'preview'} onClick={() => void startApply()}>
          Apply profile to project
        </Button>
      </div>

      <Dialog
        open={confirmOpen}
        title="Replace Current and apply this profile?"
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button onClick={() => setConfirmOpen(false)}>Cancel</Button>
            <Button variant="primary" busy={actionBusy === 'apply'} onClick={() => void applyWithConfirm(true)}>
              Replace Current and apply
            </Button>
          </>
        }
      >
        <p>
          This project&apos;s Current selection is{' '}
          {preview?.currentIsHeadless ? 'Headless' : 'different from this profile'} or includes pinned versions. Applying will replace
          Current with the profile&apos;s selection at latest versions, removing pins and discarding local Current changes that are not saved
          in a profile.
        </p>
        <p className="muted">
          Current: {currentCount} item(s) · Profile: {desiredCount} item(s). Applying always writes files even when auto-apply is off.
        </p>
        <p className="muted">
          Other projects are not changed. After apply, OpenCode must reload or restart; a running session is not switched automatically.
        </p>
      </Dialog>
      {historyOpen ? (
        <ProfileHistoryDialog
          profile={profile}
          onClose={() => setHistoryOpen(false)}
          onRestored={(message) => props.onProfileRestored(message)}
        />
      ) : null}
    </div>
  );
}

function ProfileActionDialog(props: {
  action: { type: 'new' } | { type: 'rename' | 'clone' | 'archive'; profile: ProfileSummary };
  projectId: string;
  onClose: () => void;
  onCreated: (profile: ProfileSummary) => Promise<void> | void;
  onRenamed: (profile: ProfileSummary) => Promise<void> | void;
  onCloned: (profile: ProfileSummary) => Promise<void> | void;
  onArchived: (profile: ProfileSummary) => Promise<void> | void;
}) {
  const existing = props.action.type === 'new' ? null : props.action.profile;
  const [name, setName] = useState(existing ? (props.action.type === 'clone' ? `${existing.name} copy` : existing.name) : '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function execute() {
    setBusy(true);
    setError(null);
    try {
      if (props.action.type === 'new') {
        if (!name.trim()) throw new ApiError('validation_failed', 'Profile name is required.', 400);
        const created = await api.createProfile({
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
        });
        await props.onCreated(created);
      } else if (props.action.type === 'rename') {
        if (!name.trim()) throw new ApiError('validation_failed', 'Profile name is required.', 400);
        const renamed = await api.updateProfile(existing!.id, {
          expectedToken: existing!.token,
          name: name.trim(),
          description: description.trim() || null,
        });
        await props.onRenamed(renamed);
      } else if (props.action.type === 'clone') {
        if (!name.trim()) throw new ApiError('validation_failed', 'Profile name is required.', 400);
        const cloned = await api.cloneProfile(existing!.id, { expectedToken: existing!.token, name: name.trim() });
        await props.onCloned(cloned);
      } else {
        const archived = await api.archiveProfile(existing!.id, existing!.token);
        await props.onArchived(archived);
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const title =
    props.action.type === 'new'
      ? 'New profile'
      : props.action.type === 'rename'
        ? 'Rename profile'
        : props.action.type === 'clone'
          ? 'Clone profile'
          : `Archive "${existing?.name}"?`;

  return (
    <Dialog
      open
      title={title}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{props.action.type === 'archive' ? 'Keep profile' : 'Cancel'}</Button>
          <Button
            variant={props.action.type === 'archive' ? 'danger' : 'primary'}
            busy={busy}
            onClick={() => void execute()}
          >
            {props.action.type === 'new'
              ? 'Create profile'
              : props.action.type === 'rename'
                ? 'Save name'
                : props.action.type === 'clone'
                  ? 'Clone profile'
                  : 'Archive profile'}
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      {props.action.type === 'archive' ? (
        <p>
          Archiving a profile is terminal in version 1: it cannot be edited, restored, unarchived, or applied. It is removed from project
          tabs, but no project Current selection or applied files are changed. Its history remains visible.
        </p>
      ) : (
        <>
          <Field label="Profile name" required>
            <input type="text" value={name} onChange={(event) => setName(event.target.value)} aria-label="Profile name" autoComplete="off" />
          </Field>
          {props.action.type !== 'clone' ? (
            <Field label="Description (optional)">
              <input
                type="text"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                aria-label="Profile description"
              />
            </Field>
          ) : null}
          {props.action.type === 'clone' ? (
            <p className="muted">Cloning copies the current saved selection into a new independent profile. Projects are unchanged.</p>
          ) : null}
        </>
      )}
    </Dialog>
  );
}

function SaveProfileDialog(props: {
  projectId: string;
  expectedToken: string;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (!name.trim()) {
      setError(new ApiError('validation_failed', 'Profile name is required.', 400));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.saveCurrentAsProfile(props.projectId, {
        expectedToken: props.expectedToken,
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      props.onSaved(result.name);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Save Current as profile"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save profile
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      <p className="muted">Creates a new saved profile with the enabled item IDs at their latest versions. Existing profiles are never overwritten.</p>
      <Field label="Profile name" required>
        <input type="text" value={name} onChange={(event) => setName(event.target.value)} aria-label="Profile name" />
      </Field>
      <Field label="Description (optional)">
        <input type="text" value={description} onChange={(event) => setDescription(event.target.value)} aria-label="Profile description" />
      </Field>
    </Dialog>
  );
}

export function DriftResolutionDialog(props: {
  projectId: string;
  drift: DriftReport;
  onClose: () => void;
  onResolved: (result: DriftResolutionResult) => void;
}) {
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'overwrite' | 'restore_last_applied' | null>(null);
  const entries = props.drift.entries;

  async function resolve(action: 'overwrite' | 'restore_last_applied' | 'cancel' | 'edit') {
    setBusy(true);
    setError(null);
    try {
      const result = await api.resolveDrift(
        props.projectId,
        { action, paths: props.drift.paths },
        makeIdempotencyKey(`drift-${action}`),
      );
      props.onResolved(result);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      wide
      title="Resolve external changes"
      onClose={props.onClose}
      footer={
        confirmAction ? (
          <>
            <Button onClick={() => setConfirmAction(null)}>Back</Button>
            <Button variant="primary" busy={busy} onClick={() => void resolve(confirmAction)}>
              {confirmAction === 'overwrite' ? 'Capture pre-image and overwrite' : 'Capture pre-image and restore last applied'}
            </Button>
          </>
        ) : (
          <>
            <Button busy={busy} onClick={() => void resolve('cancel')}>
              Cancel / edit Current
            </Button>
            <Button busy={busy} onClick={() => setConfirmAction('restore_last_applied')}>
              Restore last applied
            </Button>
            <Button variant="primary" busy={busy} onClick={() => setConfirmAction('overwrite')}>
              Overwrite with app state
            </Button>
          </>
        )
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      {confirmAction ? (
        <>
          <h3>{confirmAction === 'overwrite' ? 'Confirm overwrite with app state' : 'Confirm restore last applied'}</h3>
          <p>
            The following affected paths will be replaced with the desired app state: <strong>{props.drift.paths.join(', ')}</strong>.
          </p>
          <p>
            Changent will first <strong>capture an encrypted pre-image</strong> of existing changed/added regular files before modifying
            them. Missing files have no pre-image. Symlinks are never followed, and unmanaged paths outside managed trees stay untouched.
          </p>
          {confirmAction === 'restore_last_applied' ? (
            <p className="muted">
              Restore last applied rebuilds the previous successful applied file set with current credential values. If a required
              credential is missing, the restore is blocked and names the key without changing the target.
            </p>
          ) : (
            <p className="muted">
              Overwrite re-applies the current saved desired state. Drift pre-image bytes are encrypted safety backups and are never exposed
              through the API.
            </p>
          )}
          <ul className="simple-list">
            {entries.map((entry) => (
              <li key={`${entry.path}:${entry.kind}`}>
                <span>
                  <span className="mono small">{entry.path}</span>
                  {entry.note ? <span className="muted small"> — {entry.note}</span> : null}
                </span>
                <Badge tone={entry.kind === 'missing' ? 'warn' : 'bad'}>{entry.kind.replace('_', ' ')}</Badge>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <p>
            These managed paths differ from the last applied snapshot. Choose an explicit resolution; nothing changes until you confirm.
          </p>
          <ul className="simple-list">
            {entries.length === 0
              ? props.drift.paths.map((path) => (
                  <li key={path}>
                    <span className="mono small">{path}</span>
                    <Badge tone="warn">changed</Badge>
                  </li>
                ))
              : entries.map((entry) => (
                  <li key={`${entry.path}:${entry.kind}`}>
                    <span>
                      <span className="mono small">{entry.path}</span>
                      {entry.note ? <span className="muted small"> — {entry.note}</span> : null}
                    </span>
                    <Badge tone={entry.kind === 'missing' ? 'warn' : 'bad'}>{entry.kind.replace('_', ' ')}</Badge>
                  </li>
                ))}
          </ul>
          <Notice tone="info">
            Overwrite and Restore last applied capture an encrypted pre-image of existing changed files before modifying them. Unmanaged paths
            stay untouched, and symbolic links are never followed. Cancel / edit Current leaves the target files untouched.
          </Notice>
        </>
      )}
    </Dialog>
  );
}
