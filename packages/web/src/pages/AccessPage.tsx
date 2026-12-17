import type { BootstrapResponse, ProjectSummaryWithAvailability } from '../api';
import { Link } from '../router';
import { Badge } from '../ui';

export function AccessPage(props: {
  projects: ProjectSummaryWithAvailability[];
  bootstrap: BootstrapResponse;
}) {
  return (
    <section className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Access &amp; Help</p>
          <h1>Host-owned authorization</h1>
          <p className="lede">
            Changent is local-only and read-only about its own authorization. The host owns <code>access.json</code>, generated mounts, and
            the master key; this page only reports what the current runtime manifest exposes.
          </p>
        </div>
        <Badge tone="info">Vault {props.bootstrap.vault.status}</Badge>
      </header>

      <div className="panel">
        <h2>Authorized mounts and roles</h2>
        <ul className="simple-list">
          <li>
            <span>
              <code>/data</code> — application database, content-addressed blobs, encrypted credential vault, temporary uploads, and locks.
            </span>
            <Badge tone="info">read-write</Badge>
          </li>
          <li>
            <span>
              <code>/app/config/access.json</code> — generated runtime access manifest (projects and container target paths).
            </span>
            <Badge>read-only</Badge>
          </li>
          <li>
            <span>
              <code>/run/secrets/app_master_key</code> — host-generated 32-byte master key supplied as a Docker secret.
            </span>
            <Badge>read-only</Badge>
          </li>
          {props.projects.map((project) => (
            <li key={project.id}>
              <span>
                <strong>{project.name}</strong> <span className="mono small muted">{project.containerTargetPath}</span>
                {project.available ? '' : ` — ${project.unavailableReason ?? 'unavailable'}`}
              </span>
              <Badge tone={project.available ? 'good' : 'bad'}>{project.available ? 'read-write' : 'unavailable'}</Badge>
            </li>
          ))}
        </ul>
        {props.projects.length === 0 ? (
          <p className="muted">
            No projects are authorized yet. With no projects the app still starts; add a project on the host and recreate the container.
          </p>
        ) : null}
        <p className="muted small">
          The application container never receives the workspace root, host home, arbitrary project roots, source repositories, or the Docker
          socket. Only each project&apos;s mounted <code>.opencode/</code> directory is writable.
        </p>
      </div>

      <div className="panel">
        <h2>Host commands and restart requirement</h2>
        <pre className="code-block">
          <code>{`make add-project NAME=my-project PROJECT_PATH=/absolute/path/to/project
make restart
make authorized
make remove-project NAME=my-project
make remove-project ID=<project-uuid>`}</code>
        </pre>
        <p>
          Authorization changes are made only with these host commands and never from inside the application. Adding or removing a project
          requires recreating the container with <code>make restart</code>; <code>make authorized</code> reports whether the running
          container mounts match the declared authorization and flags “restart required” when they differ.
        </p>
        <p className="muted small">
          Removing authorization never deletes host project files or application history. Re-adding the same path creates a new project ID;
          prior history stays under the old ID. Other host targets include <code>make init</code>, <code>make start</code>,{' '}
          <code>make stop</code>, <code>make status</code>, and <code>make logs</code>.
        </p>
      </div>

      <div className="panel">
        <h2>How configuration and files work</h2>
        <ul className="help-list">
          <li>
            <strong>Project-level scope:</strong> version 1 manages only project <code>.opencode/</code> files. There is no global{' '}
            <code>~/.config/opencode</code> target.
          </li>
          <li>
            <strong>Full replacement:</strong> Changent generates and fully replaces its managed <code>opencode.json</code>; there is no base
            config, deep merge, or last-wins key conflict. Duplicate root keys block apply and name every conflicting block.
          </li>
          <li>
            <strong>Unmanaged files:</strong> other files in <code>.opencode/</code> (commands, plugins, tools, manual skills/agents) are
            unmanaged and never modified. Unmanaged collisions block apply.
          </li>
          <li>
            <strong>Profiles and Current:</strong> profiles are global saved templates. Each project has an independent Current selection; a
            Current that matches no saved profile is Headless. Editing a profile or library item never silently mutates another
            project&apos;s applied files.
          </li>
          <li>
            <strong>Manual and auto-apply:</strong> Apply is manual by default. Auto-apply is a persisted per-project switch and pauses when
            external drift is detected. Applying a profile is explicit and always applies once.
          </li>
          <li>
            <strong>OpenCode reload:</strong> applying writes files to disk. It does not run OpenCode, reload a running process, or switch the
            agent in an active session. Restart or reload OpenCode (or start a new session) to pick up changes.
          </li>
          <li>
            <strong>Rollback and pins:</strong> restoring a project snapshot pins every restored item to its historical version and
            re-renders using current credential values; historical credential values are not retained. Restores append new revisions and never
            rewrite history.
          </li>
          <li>
            <strong>Credentials and key backup:</strong> credential values are write-only and encrypted with the host master key. Back up{' '}
            <code>.secrets/master.key</code> separately from <code>data/</code>. Losing the key makes stored values and encrypted safety
            pre-images unrecoverable; restoring <code>data/</code> without the original key keeps non-secret state only.
          </li>
          <li>
            <strong>Non-goals:</strong> no built-in agent/skill management, private GitHub or arbitrary Git hosts, automatic GitHub updates,
            secret reveal, session control, or multi-user/remote hosting.
          </li>
        </ul>
      </div>

      <div className="panel">
        <h2>Where to go next</h2>
        <div className="inline-actions">
          <Link to="/library" className="btn btn-secondary">
            Library
          </Link>
          <Link to="/secrets" className="btn btn-secondary">
            Secrets
          </Link>
          {props.projects[0] ? (
            <Link to={`/projects/${encodeURIComponent(props.projects[0].id)}/current`} className="btn btn-primary">
              Open project workspace
            </Link>
          ) : null}
        </div>
      </div>
    </section>
  );
}
