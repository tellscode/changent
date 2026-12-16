import type { BootstrapResponse, ProjectSummaryWithAvailability } from '../api';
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
          <p className="lede">The application only writes to the mounted <code>.opencode/</code> directory of each authorized project.</p>
        </div>
      </header>
      <div className="panel">
        <h2>Authorized projects</h2>
        {props.projects.length === 0 ? (
          <p className="muted">No projects are authorized. Run the host commands below and recreate the container.</p>
        ) : (
          <ul className="simple-list">
            {props.projects.map((project) => (
              <li key={project.id}>
                <span>
                  <strong>{project.name}</strong> <span className="mono small muted">{project.containerTargetPath}</span>
                </span>
                <Badge tone={project.available ? 'good' : 'bad'}>{project.available ? 'read-write' : 'unavailable'}</Badge>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="panel">
        <h2>Host commands</h2>
        <pre className="code-block">
          <code>{'make add-project NAME=my-project PATH=/absolute/path/to/project\nmake restart\nmake authorized\nmake remove-project NAME=my-project'}</code>
        </pre>
        <p className="muted">
          This page is read-only. Authorization changes require the host commands above and a container recreation via{' '}
          <code>make restart</code>.
        </p>
      </div>
    </section>
  );
}
