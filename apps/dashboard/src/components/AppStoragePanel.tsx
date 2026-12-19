import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { FolderOpen, HardDrive, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatBytes, formatRelativeTime } from '../lib/format';
import type { PersistentVolume, VolumeEntry } from '../lib/types';
import { ConfirmDialog } from './ConfirmDialog';
import { EmptyState } from './EmptyState';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';

export function AppStoragePanel({ appId }: { appId: string }) {
  const { can } = useAuth();
  const { notify } = useToast();
  const canWrite = can('apps:write');

  const [sharedDir, setSharedDir] = useState('');
  const [volumes, setVolumes] = useState<PersistentVolume[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [relativePath, setRelativePath] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [browseTarget, setBrowseTarget] = useState<PersistentVolume | null>(null);
  const [entries, setEntries] = useState<VolumeEntry[]>([]);
  const [entriesLoading, setEntriesLoading] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<PersistentVolume | null>(null);
  const [deleteFiles, setDeleteFiles] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.listAppStorage(appId, signal);
      setSharedDir(res.sharedDir);
      setVolumes(res.items);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(formatApiErrorMessage(err));
      }
    } finally {
      setLoading(false);
    }
  }, [appId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const res = await api.createAppVolume(appId, {
        name: name.trim(),
        relativePath: relativePath.trim(),
        description: description.trim() || null,
      });
      setVolumes((prev) => [...prev, res.volume]);
      setCreateOpen(false);
      setName('');
      setRelativePath('');
      setDescription('');
      notify(`Created persistent volume '${res.volume.name}'.`, 'ok');
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleMeasure = async (vol: PersistentVolume) => {
    setBusyId(vol.id);
    try {
      const res = await api.measureAppVolume(appId, vol.id);
      setVolumes((prev) => prev.map((v) => (v.id === vol.id ? res.volume : v)));
      notify(
        `${vol.name}: ${formatBytes(res.volume.sizeBytes)} (${res.fileCount} files${res.truncated ? ', truncated' : ''}).`,
        'ok',
      );
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBrowse = async (vol: PersistentVolume) => {
    setBrowseTarget(vol);
    setEntries([]);
    setEntriesLoading(true);
    try {
      const res = await api.listVolumeEntries(appId, vol.id);
      setEntries(res.entries);
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setEntriesLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await api.deleteAppVolume(appId, deleteTarget.id, deleteFiles);
      setVolumes((prev) => prev.filter((v) => v.id !== deleteTarget.id));
      notify(
        deleteFiles
          ? `Removed '${deleteTarget.name}' and deleted its files.`
          : `Detached '${deleteTarget.name}' (files kept on disk).`,
        'ok',
      );
      setDeleteTarget(null);
      setDeleteFiles(false);
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="panel" aria-labelledby="storage-heading">
      <div className="panel-header">
        <div>
          <h2 id="storage-heading" className="panel-title">
            Persistent storage
          </h2>
          <p className="cell-sub" style={{ marginTop: 4 }}>
            Directories under <span className="mono">{sharedDir || 'shared/'}</span> survive deployments, rollbacks, and release pruning. Exposed to apps as <span className="mono">MEOWDEPLOY_SHARED_DIR</span>.
          </p>
        </div>
        {canWrite && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setFormError(null);
              setCreateOpen(true);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            Add volume
          </button>
        )}
      </div>

      <div className="panel-body">
        {error && <ErrorBanner message={error} onRetry={() => void load()} />}

        {loading ? (
          <p className="muted">Loading persistent volumes…</p>
        ) : volumes.length === 0 ? (
          <EmptyState
            icon={<HardDrive size={20} />}
            title="No persistent volumes attached"
            text="Create directories like uploads, database, or cache inside shared/ so deployments never overwrite user data."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Path</th>
                  <th>Size</th>
                  <th>Measured</th>
                  <th className="table-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {volumes.map((vol) => (
                  <tr key={vol.id}>
                    <td>
                      <div style={{ fontWeight: 500 }}>{vol.name}</div>
                      {vol.description && <div className="cell-sub">{vol.description}</div>}
                    </td>
                    <td className="mono cell-sub">shared/{vol.relativePath}</td>
                    <td className="tabular">{formatBytes(vol.sizeBytes)}</td>
                    <td className="tabular cell-sub">
                      {vol.lastMeasuredAt ? formatRelativeTime(vol.lastMeasuredAt) : 'Not measured'}
                    </td>
                    <td className="table-actions">
                      <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busyId === vol.id}
                          onClick={() => void handleMeasure(vol)}
                        >
                          <RefreshCw size={13} aria-hidden="true" />
                          Measure
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleBrowse(vol)}
                        >
                          <FolderOpen size={13} aria-hidden="true" />
                          Entries
                        </button>
                        {canWrite && (
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-sm"
                            onClick={() => {
                              setDeleteFiles(false);
                              setDeleteTarget(vol);
                            }}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            Remove
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal open={createOpen} title="Add persistent volume" onClose={() => !saving && setCreateOpen(false)}>
        <form className="form-stack" onSubmit={(e) => void handleCreate(e)}>
          {formError && <ErrorBanner message={formError} />}
          <div className="field">
            <label htmlFor="vol-name" className="field-label">Volume name</label>
            <input
              id="vol-name"
              className="input mono"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (!relativePath) setRelativePath(e.target.value);
              }}
              placeholder="uploads"
              required
              disabled={saving}
            />
          </div>
          <div className="field">
            <label htmlFor="vol-path" className="field-label">Relative path inside shared/</label>
            <input
              id="vol-path"
              className="input mono"
              value={relativePath}
              onChange={(e) => setRelativePath(e.target.value)}
              placeholder="uploads"
              required
              disabled={saving}
            />
            <span className="field-hint">Absolute paths and parent traversal (..) are blocked.</span>
          </div>
          <div className="field">
            <label htmlFor="vol-desc" className="field-label">Description (optional)</label>
            <input
              id="vol-desc"
              className="input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="User uploaded media"
              disabled={saving}
            />
          </div>
          <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-sm" onClick={() => setCreateOpen(false)}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Creating…' : 'Create volume'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={browseTarget !== null}
        title={browseTarget ? `shared/${browseTarget.relativePath}` : 'Volume entries'}
        onClose={() => setBrowseTarget(null)}
      >
        {entriesLoading ? (
          <p className="muted">Reading directory…</p>
        ) : entries.length === 0 ? (
          <p className="muted">Directory is empty.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>Size</th>
                  <th>Modified</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.name}>
                    <td className="mono">{entry.name}</td>
                    <td>{entry.kind}</td>
                    <td className="tabular">{entry.kind === 'file' ? formatBytes(entry.sizeBytes) : '—'}</td>
                    <td className="tabular cell-sub">{formatRelativeTime(entry.modifiedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Remove persistent volume"
        message={
          deleteTarget
            ? `Remove '${deleteTarget.name}' from this application? By default, files in shared/${deleteTarget.relativePath} stay on disk.`
            : ''
        }
        confirmLabel={deleteFiles ? 'Remove & delete files' : 'Detach volume'}
        danger
        busy={deleteTarget !== null && busyId === deleteTarget.id}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />
    </section>
  );
}
