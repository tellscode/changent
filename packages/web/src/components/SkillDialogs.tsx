import { useEffect, useRef, useState } from 'react';
import { SKILL_LIMITS } from '@changent/shared';
import {
  ApiError,
  api,
  friendlyErrorMessage,
  type GitHubPreview,
  type ItemDetail,
  type ItemSummary,
  type SkillFile,
  type SkillFileText,
} from '../api';
import { Badge, Button, Dialog, ErrorBanner, Field, Notice, Spinner } from '../ui';
import { HighlightedText } from './HighlightedText';

function uploadErrorMessage(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  return friendlyErrorMessage(error);
}

export function SkillUploadDialog(props: { onClose: () => void; onSaved: (message: string) => void }) {
  const [mode, setMode] = useState<'zip' | 'folder'>('zip');
  const [slug, setSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (mode === 'folder' && folderInput.current) {
      folderInput.current.setAttribute('webkitdirectory', '');
      folderInput.current.setAttribute('directory', '');
    }
  }, [mode]);

  async function handleSubmit() {
    setError(null);
    if (!slug.trim() || !displayName.trim()) {
      setError(new ApiError('validation_failed', 'Slug and display name are required.', 400));
      return;
    }
    if (files.length === 0) {
      setError(new ApiError('validation_failed', mode === 'zip' ? 'Choose a ZIP archive file.' : 'Choose a folder containing SKILL.md.', 400));
      return;
    }
    setBusy(true);
    try {
      const form = new FormData();
      form.append('slug', slug.trim());
      form.append('displayName', displayName.trim());
      if (description.trim()) form.append('description', description.trim());
      if (mode === 'zip') {
        form.append('file', files[0]!, files[0]!.name);
      } else {
        for (const file of files) {
          const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
          form.append('files', file, relative);
        }
      }
      const created = await api.uploadSkill(form);
      props.onSaved(`Uploaded skill "${created.displayName}" (version 1). It starts unattached.`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Upload skill bundle"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void handleSubmit()}>
            Upload skill
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} messageOverride={uploadErrorMessage(error)} /> : null}
      <div className="pill-filter" role="group" aria-label="Upload source">
        <button
          type="button"
          className={`btn btn-sm${mode === 'zip' ? ' selected' : ''}`}
          onClick={() => {
            setMode('zip');
            setFiles([]);
            setError(null);
          }}
        >
          ZIP archive
        </button>
        <button
          type="button"
          className={`btn btn-sm${mode === 'folder' ? ' selected' : ''}`}
          onClick={() => {
            setMode('folder');
            setFiles([]);
            setError(null);
          }}
        >
          Folder
        </button>
      </div>
      <div className="form-grid">
        <Field label="Slug" required hint="Lower-case identifier used for .opencode/skills/<slug>/">
          <input type="text" value={slug} onChange={(event) => setSlug(event.target.value)} autoComplete="off" />
        </Field>
        <Field label="Display name" required>
          <input type="text" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
        </Field>
        <Field label="Description">
          <input type="text" value={description} onChange={(event) => setDescription(event.target.value)} />
        </Field>
      </div>
      {mode === 'zip' ? (
        <Field
          label="ZIP archive"
          required
          hint={`Root SKILL.md required. Limits: ${SKILL_LIMITS.maxFiles} files, ${SKILL_LIMITS.maxFileBytes / (1024 * 1024)} MiB per file, ${SKILL_LIMITS.maxBundleBytes / (1024 * 1024)} MiB total, depth ${SKILL_LIMITS.maxDepth}.`}
        >
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            aria-label="ZIP archive file"
            onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
          />
        </Field>
      ) : (
        <Field label="Skill folder" required hint="Choose a folder whose root (or single top-level folder) contains SKILL.md.">
          <input
            ref={folderInput}
            type="file"
            multiple
            aria-label="Skill folder files"
            onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
          />
        </Field>
      )}
      <p className="muted small" aria-live="polite">
        {files.length > 0 ? `${files.length} file${files.length === 1 ? '' : 's'} selected` : 'No files selected yet.'}
      </p>
      {busy ? <Spinner label="Uploading and validating bundle" /> : null}
    </Dialog>
  );
}

export function GitHubImportDialog(props: {
  existingItems: ItemSummary[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [repository, setRepository] = useState('');
  const [ref, setRef] = useState('');
  const [subpath, setSubpath] = useState('');
  const [preview, setPreview] = useState<GitHubPreview | null>(null);
  const [selectedSubpath, setSelectedSubpath] = useState<string | null>(null);
  const [slug, setSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [updateItemId, setUpdateItemId] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [commitBusy, setCommitBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);

  const selectedCandidate = preview
    ? selectedSubpath !== null
      ? preview.candidates.find((c) => c.subpath === selectedSubpath) ?? null
      : preview.selected
    : null;
  const targetType = selectedCandidate?.type;
  const updateOptions = props.existingItems.filter(
    (item) => !item.archivedAt && (!targetType || item.category === targetType),
  );
  const selectedUpdateItem = updateOptions.find((item) => item.id === updateItemId) ?? null;

  function chooseCandidate(candidateSubpath: string) {
    setSelectedSubpath(candidateSubpath);
    const candidate = preview?.candidates.find((c) => c.subpath === candidateSubpath);
    if (candidate) {
      if (!slug) setSlug(candidate.suggestedSlug);
      if (!displayName) setDisplayName(candidate.suggestedDisplayName);
    }
    setUpdateItemId('');
  }

  async function handlePreview() {
    setPreviewBusy(true);
    setPreviewError(null);
    setError(null);
    try {
      const result = await api.githubPreview({
        repository: repository.trim(),
        ...(ref.trim() ? { ref: ref.trim() } : {}),
        ...(subpath.trim() ? { subpath: subpath.trim() } : {}),
      });
      setPreview(result);
      if (result.selected) {
        chooseCandidate(result.selected.subpath);
        if (!slug) setSlug(result.selected.suggestedSlug);
        if (!displayName) setDisplayName(result.selected.suggestedDisplayName);
      } else {
        setSelectedSubpath(null);
      }
    } catch (err) {
      setPreview(null);
      setPreviewError(err);
    } finally {
      setPreviewBusy(false);
    }
  }

  async function handleCommit() {
    if (!preview || (preview.ambiguous && selectedSubpath === null)) return;
    setCommitBusy(true);
    setError(null);
    try {
      const result = await api.githubCommit({
        repository: repository.trim(),
        resolvedCommit: preview.resolvedCommit,
        ref: preview.ref,
        ...(selectedSubpath !== null ? { subpath: selectedSubpath } : {}),
        ...(!updateItemId && slug.trim() ? { slug: slug.trim() } : {}),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(updateItemId ? { updateItemId, expectedToken: selectedUpdateItem?.token } : {}),
      });
      props.onSaved(
        `${result.action === 'created' ? 'Imported' : 'Updated'} ${result.category} "${result.slug}" pinned to commit ${result.resolvedCommit.slice(0, 10)}….`,
      );
    } catch (err) {
      setError(err);
    } finally {
      setCommitBusy(false);
    }
  }

  const candidateFiles = selectedCandidate?.files ?? preview?.files ?? [];

  return (
    <Dialog
      open
      wide
      title="Import from public GitHub"
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button
            variant="primary"
            busy={commitBusy}
            disabled={!preview || (preview.ambiguous && selectedSubpath === null) || Boolean(selectedCandidate?.subpath === undefined)}
            onClick={() => void handleCommit()}
          >
            {updateItemId ? 'Update item from GitHub' : 'Create item from GitHub'}
          </Button>
        </>
      }
    >
      {error ? <ErrorBanner error={error} /> : null}
      {previewError ? <ErrorBanner error={previewError} title="Preview failed" /> : null}
      <p className="muted small">Public GitHub repositories only. Imports are pinned to a resolved commit SHA and never auto-update.</p>
      <div className="form-grid">
        <Field label="Repository" required hint="owner/repo or https://github.com/owner/repo">
          <input
            type="text"
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
            placeholder="owner/repo"
            aria-label="GitHub repository"
          />
        </Field>
        <Field label="Ref (optional)" hint="Branch, tag, or commit. Defaults to the repository default branch.">
          <input type="text" value={ref} onChange={(event) => setRef(event.target.value)} aria-label="GitHub ref" />
        </Field>
        <Field label="Subpath (optional)" hint="Repository-relative path to one skill directory or agent file.">
          <input type="text" value={subpath} onChange={(event) => setSubpath(event.target.value)} aria-label="GitHub subpath" />
        </Field>
      </div>
      <div className="inline-actions" style={{ marginBottom: '0.75rem' }}>
        <Button busy={previewBusy} onClick={() => void handlePreview()}>
          Preview import
        </Button>
        {preview ? (
          <span className="muted small">
            Resolved commit <code>{preview.resolvedCommit}</code> · ref <code>{preview.ref}</code>
          </span>
        ) : null}
      </div>

      {preview ? (
        <div className="panel" aria-label="GitHub import preview">
          <div className="card-title-row">
            <h3>Preview</h3>
            <Badge tone={preview.ambiguous ? 'warn' : 'good'}>{preview.ambiguous ? 'Multiple candidates' : 'Ready to import'}</Badge>
          </div>
          <p className="muted small">
            {preview.repository.url} · commit <code>{preview.resolvedCommit}</code> · ref <code>{preview.ref}</code>
          </p>
          {preview.ambiguous ? (
            <Notice tone="warn" title="Choose a subpath">
              This repository contains more than one importable item. Select one explicitly; ambiguous imports are never resolved
              automatically.
            </Notice>
          ) : null}
          <div className="candidate-list">
            {preview.candidates.map((candidate) => {
              const active = selectedSubpath === candidate.subpath;
              return (
                <button
                  key={`${candidate.type}:${candidate.subpath}`}
                  type="button"
                  className={`candidate-card${active ? ' active' : ''}`}
                  onClick={() => chooseCandidate(candidate.subpath)}
                  aria-pressed={active}
                >
                  <span>
                    <strong>{candidate.suggestedDisplayName}</strong> <Badge>{candidate.type}</Badge>
                    <br />
                    <span className="mono small muted">{candidate.subpath || '(repository root)'}</span>
                  </span>
                  <Badge tone={active ? 'good' : 'neutral'}>{active ? 'Selected' : 'Choose'}</Badge>
                </button>
              );
            })}
          </div>
          {selectedCandidate ? (
            <>
              <h4>Discovered files</h4>
              <ul className="simple-list">
                {candidateFiles.map((file) => (
                  <li key={file.path}>
                    <span className="mono small">{file.path}</span>
                    <span className="inline-actions">
                      <span className="muted small">{file.size} bytes</span>
                      {file.binary ? <Badge tone="info">binary</Badge> : null}
                      {file.executable ? <Badge tone="warn">executable</Badge> : null}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <div className="form-grid" style={{ marginTop: '0.75rem' }}>
            <Field label="Target">
              <select value={updateItemId} onChange={(event) => setUpdateItemId(event.target.value)} aria-label="Import target">
                <option value="">Create new item</option>
                {updateOptions.map((item) => (
                  <option key={item.id} value={item.id}>
                    Update existing: {item.displayName} (v{item.latestVersionNumber}, {item.slug})
                  </option>
                ))}
              </select>
            </Field>
            {!updateItemId ? (
              <>
                <Field label="Slug">
                  <input type="text" value={slug} onChange={(event) => setSlug(event.target.value)} aria-label="Imported item slug" />
                </Field>
                <Field label="Display name">
                  <input
                    type="text"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    aria-label="Imported item display name"
                  />
                </Field>
              </>
            ) : (
              <Field label="Display name (optional)">
                <input
                  type="text"
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  aria-label="Imported item display name"
                />
              </Field>
            )}
            <Field label="Description (optional)">
              <input
                type="text"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                aria-label="Imported item description"
              />
            </Field>
          </div>
          {updateItemId && selectedUpdateItem ? (
            <p className="muted small">
              Update import creates a new version for "{selectedUpdateItem.displayName}" with new GitHub provenance. The old version is
              never rewritten and the item is never enabled automatically.
            </p>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}

export function SkillBundleDialog(props: {
  itemId: string;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [files, setFiles] = useState<SkillFile[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileData, setFileData] = useState<SkillFileText | null>(null);
  const [editContent, setEditContent] = useState('');
  const [addPath, setAddPath] = useState('');
  const [addContent, setAddContent] = useState('');
  const [addExecutable, setAddExecutable] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  async function loadAll(selectPath?: string) {
    const [item, fileList] = await Promise.all([api.getItem(props.itemId), api.listSkillFiles(props.itemId)]);
    setDetail(item);
    setFiles(fileList);
    const nextPath = selectPath ?? selectedPath ?? fileList.find((f) => f.path === 'SKILL.md')?.path ?? fileList[0]?.path ?? null;
    setSelectedPath(nextPath);
    if (nextPath) await loadFile(nextPath);
    else setFileData(null);
  }

  async function loadFile(path: string) {
    setLoadingFile(true);
    try {
      const data = await api.readSkillFile(props.itemId, path);
      setFileData(data);
      setEditContent(data.content ?? '');
    } catch (err) {
      setError(err);
    } finally {
      setLoadingFile(false);
    }
  }

  useEffect(() => {
    let active = true;
    Promise.all([api.getItem(props.itemId), api.listSkillFiles(props.itemId)])
      .then(async ([item, fileList]) => {
        if (!active) return;
        setDetail(item);
        setFiles(fileList);
        const initial = fileList.find((f) => f.path === 'SKILL.md')?.path ?? fileList[0]?.path ?? null;
        setSelectedPath(initial);
        if (initial) {
          const data = await api.readSkillFile(props.itemId, initial);
          if (!active) return;
          setFileData(data);
          setEditContent(data.content ?? '');
        }
      })
      .catch((err) => {
        if (active) setError(err);
      });
    return () => {
      active = false;
    };
  }, [props.itemId]);

  async function applyEdit(input: { upserts?: Array<{ path: string; content: string; executable?: boolean }>; deletes?: string[] }, message: string) {
    if (!detail) return;
    setBusy(true);
    setError(null);
    try {
      await api.editSkillBundle(props.itemId, {
        expectedToken: detail.token,
        upserts: input.upserts ?? [],
        deletes: input.deletes ?? [],
      });
      props.onChanged(message);
      setSavedMessage(message);
      await loadAll(input.upserts?.[0]?.path ?? selectedPath ?? undefined);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const selectedFile = files.find((f) => f.path === selectedPath) ?? null;

  return (
    <Dialog
      open
      wide
      title={`Skill bundle — ${detail?.displayName ?? 'Loading'}`}
      onClose={props.onClose}
      footer={<Button onClick={props.onClose}>Close</Button>}
    >
      {error ? <ErrorBanner error={error} /> : null}
      {savedMessage ? (
        <Notice tone="good" title="Skill updated">
          {savedMessage}
        </Notice>
      ) : null}
      {!detail ? (
        <Spinner label="Loading skill bundle" />
      ) : (
        <>
          <div className="inline-actions" style={{ marginBottom: '0.6rem' }}>
            <Badge tone="info">Source: {detail.provenance.source}</Badge>
            <Badge>Version {detail.latestVersionNumber}</Badge>
            {detail.provenance.originalName ? <Badge>Original: {detail.provenance.originalName}</Badge> : null}
            {detail.provenance.commitSha ? <Badge>Commit {detail.provenance.commitSha.slice(0, 10)}…</Badge> : null}
          </div>
          {detail.provenance.url ? <p className="muted small mono">{detail.provenance.url}</p> : null}
          <p className="muted small">
            Imported skill content is untrusted data. Changent never executes bundle scripts or claims to vet their behavior.
          </p>
          <div className="split-layout">
            <div className="panel" aria-label="Bundle files">
              <h3>Files</h3>
              <ul className="file-tree">
                {files.map((file) => (
                  <li key={file.path}>
                    <button
                      type="button"
                      className={`file-button${selectedPath === file.path ? ' active' : ''}`}
                      aria-pressed={selectedPath === file.path}
                      onClick={() => {
                        setSelectedPath(file.path);
                        setError(null);
                        void loadFile(file.path);
                      }}
                    >
                      <span className="mono small">{file.path}</span>
                      <span className="inline-actions">
                        {file.binary ? <Badge tone="info">binary</Badge> : null}
                        {file.executable ? <Badge tone="warn">exec</Badge> : null}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="add-file-form">
                <h3>Add file</h3>
                <Field label="Relative path">
                  <input type="text" value={addPath} onChange={(event) => setAddPath(event.target.value)} aria-label="New file path" />
                </Field>
                <Field label="UTF-8 text content">
                  <textarea value={addContent} onChange={(event) => setAddContent(event.target.value)} rows={4} aria-label="New file content" />
                </Field>
                <label className="switch-row">
                  <input type="checkbox" checked={addExecutable} onChange={(event) => setAddExecutable(event.target.checked)} />
                  Executable (0755)
                </label>
                <Button
                  busy={busy}
                  disabled={!addPath.trim()}
                  onClick={() =>
                    void applyEdit(
                      { upserts: [{ path: addPath.trim(), content: addContent, executable: addExecutable }] },
                      `Added file "${addPath.trim()}" as a new version.`,
                    )
                  }
                >
                  Add file
                </Button>
              </div>
            </div>
            <div className="panel">
              {selectedFile ? (
                <>
                  <div className="card-title-row">
                    <h3 className="mono">{selectedFile.path}</h3>
                    <span className="inline-actions">
                      <Badge>{selectedFile.size} bytes</Badge>
                      <Badge>mode {selectedFile.mode.toString(8)}</Badge>
                    </span>
                  </div>
                  {loadingFile || !fileData ? (
                    <Spinner label="Loading file" />
                  ) : fileData.binary ? (
                    <div>
                      <Notice tone="info" title="Binary asset">
                        This file is opaque binary data and is never decoded as text or templated.
                      </Notice>
                      <p className="muted small">
                        Hash <code>{fileData.hash}</code> · {fileData.size} bytes
                      </p>
                      <a
                        className="btn btn-secondary"
                        href={api.skillDownloadUrl(props.itemId, fileData.path)}
                        download={fileData.path.split('/').pop()}
                      >
                        Download binary file
                      </a>
                    </div>
                  ) : (
                    <>
                      <div className="preview-block">
                        <h4>Safe text preview</h4>
                        <HighlightedText text={editContent} className="diff-list" />
                      </div>
                      <Field label="Edit UTF-8 text file" hint="Saving creates a new immutable version. Markdown/HTML is shown as text only.">
                        <textarea
                          value={editContent}
                          onChange={(event) => setEditContent(event.target.value)}
                          rows={10}
                          aria-label="Skill file text editor"
                        />
                      </Field>
                      <div className="inline-actions">
                        <Button
                          variant="primary"
                          busy={busy}
                          onClick={() =>
                            void applyEdit(
                              {
                                upserts: [
                                  {
                                    path: selectedFile.path,
                                    content: editContent,
                                    executable: selectedFile.executable,
                                  },
                                ],
                              },
                              `Saved "${selectedFile.path}" as a new version.`,
                            )
                          }
                        >
                          Save file as new version
                        </Button>
                        <Button
                          variant="danger"
                          busy={busy}
                          disabled={selectedFile.path === 'SKILL.md'}
                          title={selectedFile.path === 'SKILL.md' ? 'SKILL.md is required' : 'Remove this file'}
                          onClick={() => void applyEdit({ deletes: [selectedFile.path] }, `Removed "${selectedFile.path}" as a new version.`)}
                        >
                          Remove file
                        </Button>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <p className="muted">Choose a file from the tree.</p>
              )}
            </div>
          </div>
        </>
      )}
    </Dialog>
  );
}
