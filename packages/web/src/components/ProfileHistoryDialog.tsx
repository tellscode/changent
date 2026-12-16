import { useCallback, useEffect, useState } from 'react';
import { api, type ProfileSummary } from '../api';
import { Badge, Button, Dialog, ErrorBanner, Notice, Spinner } from '../ui';
import { formatTime } from '../format';

interface ProfileRevision {
  id: string;
  seq: number;
  timestamp: string;
  kind: string;
  restoredFrom?: string;
  payload: {
    name?: string;
    description?: string | null;
    enabled?: Record<string, string[]>;
    restoredFrom?: string;
  };
}

function revisionSummary(revision: ProfileRevision): string {
  if (revision.kind === 'profile.created') return 'Profile created';
  if (revision.kind === 'profile.archived') return 'Profile archived (terminal)';
  if (revision.kind === 'profile.restored') return `Selection restored from ${revision.restoredFrom?.slice(0, 12) ?? 'earlier revision'}…`;
  if (revision.kind === 'profile.updated') {
    const enabled = revision.payload.enabled;
    const count = enabled ? Object.values(enabled).reduce((sum, ids) => sum + ids.length, 0) : 0;
    return `Template updated (${count} enabled item${count === 1 ? '' : 's'})`;
  }
  return revision.kind;
}

export function ProfileHistoryDialog(props: {
  profile: ProfileSummary;
  onClose: () => void;
  onRestored: (message: string) => Promise<void> | void;
}) {
  const [revisions, setRevisions] = useState<ProfileRevision[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirmRevision, setConfirmRevision] = useState<ProfileRevision | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.profileHistory(props.profile.id);
      setRevisions(result.items as ProfileRevision[]);
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [props.profile.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function restore(revision: ProfileRevision) {
    setRestoring(true);
    setError(null);
    try {
      await api.restoreProfileRevision(props.profile.id, {
        expectedToken: props.profile.token,
        revisionId: revision.id,
      });
      const message = `Restored an older profile selection as a new revision. Project Current selections are unchanged; projects that previously matched the old saved template may now be Headless.`;
      setNotice(message);
      setConfirmRevision(null);
      await props.onRestored(message);
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Dialog
      open
      wide
      title={`Profile history — ${props.profile.name}`}
      onClose={props.onClose}
      footer={<Button onClick={props.onClose}>Close</Button>}
    >
      {error ? <ErrorBanner error={error} /> : null}
      {notice ? (
        <Notice tone="good" title="Profile restored">
          {notice}
        </Notice>
      ) : null}
      <p className="muted small">
        Restoring appends a new profile revision; earlier revisions are never rewritten. Restoring never changes any project Current
        selection.
      </p>
      {!revisions && !error ? <Spinner label="Loading profile history" /> : null}
      {revisions ? (
        <ul className="history-list">
          {revisions.map((revision) => {
            const restorable =
              revision.kind !== 'profile.archived' && revision.payload.enabled !== undefined && revision.kind !== 'profile.archived';
            return (
              <li className="history-entry" key={revision.id}>
                <div className="history-head">
                  <div className="inline-actions">
                    <Badge tone={revision.kind === 'profile.restored' ? 'info' : revision.kind === 'profile.archived' ? 'warn' : 'neutral'}>
                      {revision.kind}
                    </Badge>
                    <span className="muted small">#{revision.seq}</span>
                  </div>
                  <span className="muted small">{formatTime(revision.timestamp)}</span>
                </div>
                <p>{revisionSummary(revision)}</p>
                {revision.restoredFrom ? <p className="mono small muted">restoredFrom {revision.restoredFrom}</p> : null}
                {restorable && revision.id !== confirmRevision?.id ? (
                  <Button onClick={() => setConfirmRevision(revision)}>Restore this selection</Button>
                ) : null}
                {confirmRevision?.id === revision.id ? (
                  <div className="notice notice-warn" role="region" aria-label="Confirm profile restore">
                    <p>
                      Restore this revision&apos;s selection as a new latest profile revision. The profile name stays the same, existing
                      project Current selections and applied files are not changed, and previously matching projects can become Headless.
                    </p>
                    <div className="inline-actions">
                      <Button onClick={() => setConfirmRevision(null)}>Cancel</Button>
                      <Button variant="primary" busy={restoring} onClick={() => void restore(revision)}>
                        Confirm profile restore
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </Dialog>
  );
}
