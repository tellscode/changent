import { useEffect, useState } from 'react';
import { api, type CredentialSummary, type ProjectSummaryWithAvailability } from '../api';
import { Badge, EmptyState, ErrorBanner, Spinner } from '../ui';

export function SecretsPage(props: {
  projects: ProjectSummaryWithAvailability[];
  vault: { status: 'available' | 'unavailable' };
}) {
  const [credentials, setCredentials] = useState<CredentialSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function load() {
    setError(null);
    try {
      const result = await api.listSecrets();
      setCredentials(result.credentials);
    } catch (err) {
      setError(err);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <section className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Secrets</p>
          <h1>Write-only credentials</h1>
          <p className="lede">Credential values are encrypted at rest and never shown again after submission.</p>
        </div>
        <Badge tone={props.vault.status === 'available' ? 'good' : 'bad'}>
          Vault {props.vault.status === 'available' ? 'available' : 'unavailable'}
        </Badge>
      </header>
      {error ? <ErrorBanner error={error} onRetry={() => void load()} /> : null}
      {!credentials && !error ? <Spinner label="Loading credentials" /> : null}
      {credentials && credentials.length === 0 ? (
        <EmptyState title="No credentials stored">
          Credential management controls will appear here as part of the Secrets workflow.
        </EmptyState>
      ) : null}
      {credentials && credentials.length > 0 ? (
        <ul className="simple-list">
          {credentials.map((cred) => (
            <li key={`${cred.scope}-${cred.projectId ?? 'global'}-${cred.name}`}>
              <span>{cred.name}</span>
              <Badge>{cred.scope}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="muted small">{props.projects.length} authorized project(s).</p>
    </section>
  );
}
