import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  type ApplyOperation,
  type ApplyStatus,
  type ProjectHistoryResponse,
  type ProjectState,
  type SnapshotDetail,
} from '../api';
import { Badge, Button, Dialog, EmptyState, ErrorBanner, Notice, Spinner } from '../ui';
import { formatTime, makeIdempotencyKey } from '../format';
import { Link } from '../router';
import { HighlightedText } from '../components/HighlightedText';

interface TimelineEntry {
  id: string;
  seq: number | null;
  timestamp: string;
  kind: string;
  summary: string;
  trigger: string | null;
  snapshotId: string | null;
  restoredFrom: string | null;
  errorCode?: string | null;
  status?: string;
}

const PAGE_SIZE = 10;

export function ProjectHistoryView(props: {
  projectId: string;
  state: ProjectState;
  status: ApplyStatus | null;
  onOpenDrift: () => void;
  onRestored: (message: string) => Promise<void> | void;
}) {
  const [history, setHistory] = useState<ProjectHistoryResponse | null>(null);
  const [operations, setOperations] = useState<ApplyOperation[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [page, setPage] = useState(0);
  const [inspectSnapshotId, setInspectSnapshotId] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextHistory, nextOps] = await Promise.all([
        api.projectHistory(props.projectId, { limit: 100, offset: 0 }),
        api.listOperations(props.projectId, { limit: 100, offset: 0 }),
      ]);
      setHistory(nextHistory);
      setOperations(nextOps.operations);
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [props.projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const timeline: TimelineEntry[] = useMemo(() => {
    if (!history) return [];
    const revisionEntries: TimelineEntry[] = history.entries.map((entry) => ({
      id: entry.id,
      seq: entry.seq,
      timestamp: entry.timestamp,
      kind: entry.kind,
      summary: entry.summary,
      trigger: entry.trigger,
      snapshotId: entry.snapshotId,
      restoredFrom: entry.restoredFrom,
    }));
    const failedEntries: TimelineEntry[] = operations
      .filter((op) => op.status !== 'succeeded')
      .filter((op) => op.kind !== 'drift-cancel' && op.kind !== 'drift-edit')
      .map((op) => ({
        id: op.id,
        seq: null,
        timestamp: op.createdAt,
        kind: op.status === 'cancelled' ? 'operation.cancelled' : `operation.${op.status}`,
        summary: `${op.kind} ${op.status}: ${op.errorMessage ?? op.errorCode ?? 'no diagnostics'}`,
        trigger: op.trigger,
        snapshotId: null,
        restoredFrom: null,
        errorCode: op.errorCode,
        status: op.status,
      }));
    return [...revisionEntries, ...failedEntries].sort((a, b) => {
      const time = b.timestamp.localeCompare(a.timestamp);
      if (time !== 0) return time;
      return (b.seq ?? 0) - (a.seq ?? 0);
    });
  }, [history, operations]);

  const pageCount = Math.max(1, Math.ceil(timeline.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const visible = timeline.slice(currentPage * PAGE_SIZE, currentPage * PAGE_SIZE + PAGE_SIZE);

  function kindLabel(kind: string): string {
    switch (kind) {
      case 'apply.succeeded':
        return 'Apply';
      case 'project.restored':
        return 'Project restore';
      case 'drift.resolved':
        return 'Drift resolved';
      case 'current.updated':
        return 'Current changed';
      case 'current.auto_apply_changed':
        return 'Auto-apply changed';
      case 'operation.blocked':
        return 'Attempt blocked';
      case 'operation.failed':
        return 'Attempt failed';
      case 'operation.cancelled':
        return 'Cancelled';
      default:
        return kind;
    }
  }

  return (
    <div className="project-workspace">
      <div className="panel workspace-summary">
        <div className="card-title-row">
          <div>
            <h2>Project history</h2>
            <p className="muted small">Append-only timeline of applies, Current changes, profile applications, restores, and failed attempts.</p>
          </div>
          <Button onClick={() => void load()}>Refresh history</Button>
        </div>
        {props.status?.state === 'drifted' ? (
          <Notice tone="bad" title="External changes detected">
            Managed files were changed on disk.{' '}
            <Button onClick={props.onOpenDrift}>Resolve external changes</Button>
          </Notice>
        ) : null}
        {props.status?.state === 'blocked' && props.status.message ? (
          <Notice tone="warn" title="Current apply is blocked">
            {props.status.message}
          </Notice>
        ) : null}
      </div>

      {error ? <ErrorBanner error={error} onRetry={() => void load()} /> : null}
      {!history && !error ? <Spinner label="Loading history" /> : null}
      {history && timeline.length === 0 ? (
        <EmptyState
          title="No project history yet"
          action={
            <Link to={`/projects/${encodeURIComponent(props.projectId)}/current`} className="btn btn-primary">
              Go to Current and apply
            </Link>
          }
        >
          Apply Current or apply a profile to create the first snapshot.
        </EmptyState>
      ) : null}

      {timeline.length > 0 ? (
        <ul className="history-list">
          {visible.map((entry) => (
            <li className="history-entry" key={entry.id} data-snapshot-id={entry.snapshotId ?? undefined}>
              <div className="history-head">
                <div className="inline-actions">
                  <Badge tone={entry.kind.startsWith('operation.') ? 'bad' : entry.kind === 'apply.succeeded' ? 'good' : 'info'}>
                    {kindLabel(entry.kind)}
                  </Badge>
                  {entry.trigger ? <Badge>{entry.trigger}</Badge> : null}
                  {entry.seq ? <span className="muted small">#{entry.seq}</span> : null}
                  {entry.snapshotId ? <span className="mono small muted">{entry.snapshotId.slice(0, 14)}…</span> : null}
                </div>
                <span className="muted small">{formatTime(entry.timestamp)}</span>
              </div>
              <p>{entry.summary}</p>
              {entry.restoredFrom ? <p className="muted small mono">restoredFrom {entry.restoredFrom}</p> : null}
              {entry.snapshotId ? (
                <div className="inline-actions">
                  <Button onClick={() => setInspectSnapshotId(entry.snapshotId)}>Inspect snapshot</Button>
                  <Button variant="primary" onClick={() => setRestoreTarget(entry.snapshotId)}>
                    Restore this snapshot
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {timeline.length > PAGE_SIZE ? (
        <div className="inline-actions" aria-label="History pagination">
          <Button disabled={currentPage === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
            Newer
          </Button>
          <span className="muted small">
            Page {currentPage + 1} of {pageCount} ({timeline.length} entries)
          </span>
          <Button disabled={currentPage >= pageCount - 1} onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}>
            Older
          </Button>
        </div>
      ) : null}

      {inspectSnapshotId ? (
        <SnapshotDetailDialog
          projectId={props.projectId}
          snapshotId={inspectSnapshotId}
          onClose={() => setInspectSnapshotId(null)}
          onRestore={(snapshotId) => {
            setInspectSnapshotId(null);
            setRestoreTarget(snapshotId);
          }}
        />
      ) : null}

      {restoreTarget ? (
        <RestoreConfirmationDialog
          projectId={props.projectId}
          snapshotId={restoreTarget}
          onClose={() => {
            setRestoreTarget(null);
            void load();
          }}
          onRestored={async (message) => {
            setRestoreTarget(null);
            await props.onRestored(message);
            await load();
          }}
        />
      ) : null}
    </div>
  );
}

export function SnapshotDetailDialog(props: {
  projectId: string;
  snapshotId: string;
  onClose: () => void;
  onRestore?: (snapshotId: string) => void;
}) {
  const [detail, setDetail] = useState<SnapshotDetail | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    api
      .getSnapshotDetail(props.projectId, props.snapshotId)
      .then((result) => {
        if (active) setDetail(result);
      })
      .catch((err) => {
        if (active) setError(err);
      });
    return () => {
      active = false;
    };
  }, [props.projectId, props.snapshotId]);

  return (
    <Dialog
      open
      wide
      title={`Snapshot detail`}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Close</Button>
          {detail && props.onRestore ? (
            <Button variant="primary" onClick={() => props.onRestore!(props.snapshotId)}>
              Restore this snapshot
            </Button>
          ) : null}
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      {!detail && !error ? <Spinner label="Loading snapshot" /> : null}
      {detail ? (
        <>
          <p className="muted small">
            Trigger <strong>{detail.trigger}</strong> · created {formatTime(detail.createdAt)} · Current seq {detail.currentSeq}
            {detail.sourceProfileId ? ` · profile ${detail.sourceProfileId}` : ''}
          </p>
          <h3>Resolved item versions</h3>
          {detail.resolvedItemVersions.length === 0 ? (
            <p className="muted">No library items were resolved in this snapshot.</p>
          ) : (
            <ul className="simple-list">
              {detail.resolvedItemVersions.map((version) => (
                <li key={`${version.category}-${version.itemId}`}>
                  <span>
                    <Badge>{version.category}</Badge> {version.slug}{' '}
                    <span className="muted small">v{version.versionNumber}</span>
                  </span>
                  <span className="mono small muted">{version.versionId}</span>
                </li>
              ))}
            </ul>
          )}
          <h3>Managed paths</h3>
          <ul className="simple-list">
            {detail.files.map((file) => (
              <li key={file.path}>
                <span className="mono small">{file.path}</span>
                <span className="inline-actions">
                  <Badge>{file.mode.toString(8)}</Badge>
                  {file.secretBearing ? <Badge tone="warn">secret-bearing</Badge> : null}
                  {file.binary ? <Badge tone="info">binary</Badge> : null}
                  {!file.secretBearing && !file.binary ? (
                    <span className="mono small muted">{file.contentHash.slice(0, 12)}…</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
          <h3>Logical diff (placeholders only)</h3>
          {detail.logicalDiff.added.length + detail.logicalDiff.removed.length + detail.logicalDiff.changed.length === 0 ? (
            <p className="muted">No logical changes were recorded for these managed paths in this snapshot.</p>
          ) : null}
          {detail.logicalDiff.added.map((file) => (
            <div className="history-entry" key={`add-${file.path}`}>
              <strong>Added {file.path}</strong>
              {file.logicalTemplate ? <HighlightedText text={file.logicalTemplate} className="diff-list" /> : <p className="muted">Binary asset</p>}
            </div>
          ))}
          {detail.logicalDiff.removed.map((file) => (
            <div className="history-entry" key={`remove-${file.path}`}>
              <strong>Removed {file.path}</strong>
              {file.logicalTemplate ? <HighlightedText text={file.logicalTemplate} className="diff-list" /> : <p className="muted">Binary asset</p>}
            </div>
          ))}
          {detail.logicalDiff.changed.map((change) => (
            <div className="history-entry" key={`change-${change.path}`}>
              <strong>Changed {change.path}</strong>
              <div className="muted small">Before</div>
              {change.before.logicalTemplate ? (
                <HighlightedText text={change.before.logicalTemplate} className="diff-list" />
              ) : (
                <p className="muted">Binary asset</p>
              )}
              <div className="muted small">After</div>
              {change.after.logicalTemplate ? (
                <HighlightedText text={change.after.logicalTemplate} className="diff-list" />
              ) : (
                <p className="muted">Binary asset</p>
              )}
            </div>
          ))}
        </>
      ) : null}
    </Dialog>
  );
}

function RestoreConfirmationDialog(props: {
  projectId: string;
  snapshotId: string;
  onClose: () => void;
  onRestored: (message: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.restoreProject(
        props.projectId,
        { snapshotId: props.snapshotId },
        makeIdempotencyKey('restore'),
      );
      await props.onRestored(
        `Restored project from snapshot (pinned ${result.pinnedRefs.length} item version(s)). Current was pinned to historical versions and applied with current credential values. Files were written to disk; restart or reload OpenCode (or start a new session) to pick them up. Running sessions are not reloaded or switched automatically.`,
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
      title="Restore project snapshot?"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void confirm()}>
            Restore snapshot
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} title="Restore blocked" /> : null}
      <p>
        Restoring creates a new Current selection in which every enabled item is <strong>pinned</strong> to the item versions resolved in
        this snapshot, then applies immediately.
      </p>
      <p>
        Files are re-rendered with <strong>current credential values</strong>; historical credential values are not retained and cannot be
        restored. A missing credential blocks the restore and names the key.
      </p>
      <p className="muted">
        External drift blocks restore until resolved. Unmanaged host files are never touched, and other projects, profiles, and library
        versions remain unchanged. A failed restore appends a non-secret attempt entry to history.
      </p>
    </Dialog>
  );
}
