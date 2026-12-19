import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Archive,
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCcw,
  Scissors,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { CopyButton } from './CopyButton';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';
import { StatusBadge } from './StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatBytes, formatRelativeTime } from '../lib/format';
import type {
  Application,
  BackupKind,
  BackupRecord,
  BackupStatus,
  UpdateCheckResponse,
  UpdateStatusResponse,
} from '../lib/types';

function getBackupTone(status: BackupStatus): 'ok' | 'warn' | 'danger' | 'accent' | 'neutral' {
  switch (status) {
    case 'verified':
      return 'ok';
    case 'restored':
      return 'accent';
    case 'creating':
      return 'warn';
    case 'failed':
      return 'danger';
  }
}

export function BackupsPanel() {
  const { can } = useAuth();
  const { notify } = useToast();

  const canReadBackups = can('backups:read');
  const canWriteBackups = can('backups:write');
  const canReadSettings = can('settings:read');
  const canWriteSettings = can('settings:write');

  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create form
  const [kind, setKind] = useState<BackupKind>('database');
  const [appId, setAppId] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);

  // Action dialogs
  const [verifyBusyId, setVerifyBusyId] = useState<string | null>(null);
  const [restoringVolume, setRestoringVolume] = useState<BackupRecord | null>(null);
  const [offlineRestoreTarget, setOfflineRestoreTarget] = useState<BackupRecord | null>(null);
  const [deletingBackup, setDeletingBackup] = useState<BackupRecord | null>(null);
  const [pruneBusy, setPruneBusy] = useState(false);

  // Updates
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusResponse | null>(null);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResponse | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [rollbackOpen, setRollbackOpen] = useState(false);

  const loadAll = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const tasks: Array<Promise<void>> = [];
      if (canReadBackups) {
        tasks.push(
          api.listBackups({ page: 1, limit: 100 }).then((res) => {
            setBackups(res.items);
            setNotice(res.encryptionKeyNotice);
          }),
        );
      }
      if (can('apps:read')) {
        tasks.push(
          api.listApps().then((res) => {
            setApps(res.items);
            setAppId((prev) => prev || res.items[0]?.id || '');
          }),
        );
      }
      if (canReadSettings) {
        tasks.push(
          api.getUpdateStatus().then((st) => {
            setUpdateStatus(st);
          }),
        );
      }
      await Promise.all(tasks);
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [can, canReadBackups, canReadSettings]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateBackup = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.createBackup({
        kind,
        ...(kind === 'volume' && appId ? { applicationId: appId } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
      setNotes('');
      notify(
        `Created verified ${res.backup.kind} backup (${formatBytes(res.backup.sizeBytes)}).`,
        'ok',
      );
      await loadAll();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerify = async (bkp: BackupRecord) => {
    setVerifyBusyId(bkp.id);
    try {
      const res = await api.verifyBackup(bkp.id);
      if (res.ok) {
        notify(`Backup ${bkp.id} passed integrity verification.`, 'ok');
      } else {
        notify(`Backup ${bkp.id} failed verification: ${res.errors.join('; ')}`, 'error');
      }
      await loadAll();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setVerifyBusyId(null);
    }
  };

  const handleRestoreVolume = async () => {
    if (!restoringVolume) return;
    try {
      const res = await api.restoreBackup(restoringVolume.id, true);
      notify(
        `Restored volume backup ${restoringVolume.id}${res.safetyBackupId ? ` (safety backup: ${res.safetyBackupId})` : ''}.`,
        'ok',
      );
      setRestoringVolume(null);
      await loadAll();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handleDeleteBackup = async () => {
    if (!deletingBackup) return;
    try {
      await api.deleteBackup(deletingBackup.id);
      notify(`Deleted backup ${deletingBackup.id}.`, 'ok');
      setDeletingBackup(null);
      await loadAll();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handlePrune = async () => {
    setPruneBusy(true);
    try {
      const res = await api.pruneBackups();
      notify(`Pruned ${res.removed.length} old backup(s); kept ${res.skipped.length}.`, 'ok');
      await loadAll();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setPruneBusy(false);
    }
  };

  const handleExport = async () => {
    try {
      const payload = await api.exportBackupsMetadata();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'meowdeploy-metadata-export.json';
      a.click();
      URL.revokeObjectURL(url);
      notify('Downloaded redacted metadata export.', 'ok');
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handleCheckUpdates = async () => {
    setUpdateBusy(true);
    setUpdateError(null);
    try {
      const res = await api.checkForUpdates();
      setUpdateCheck(res);
      if (!res.configured) {
        notify(res.reason ?? 'No update manifest URL configured.', 'info');
      } else if (res.updateAvailable) {
        notify(`Update available: ${res.latestVersion}.`, 'info');
      } else {
        notify(`Already on the latest version (${res.currentVersion}).`, 'ok');
      }
    } catch (err) {
      setUpdateError(formatApiErrorMessage(err));
    } finally {
      setUpdateBusy(false);
    }
  };

  const handleRollbackUpdate = async () => {
    try {
      const res = await api.rollbackUpdate();
      notify(`Rolled back release to ${res.toVersion}. Restart the server to activate.`, 'ok');
      setRollbackOpen(false);
      await loadAll();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const offlineCommand = offlineRestoreTarget
    ? `meowdeploy backup restore ${offlineRestoreTarget.id} --yes`
    : '';

  return (
    <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
      {error && <ErrorBanner message={error} onRetry={() => void loadAll()} />}

      {canReadBackups && (
        <section className="panel" aria-labelledby="backups-heading">
          <div className="panel-header">
            <h2 id="backups-heading" className="panel-title">
              Backups & recovery
            </h2>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleExport()}
              >
                <Download size={14} aria-hidden="true" />
                Export metadata
              </button>
              {canWriteBackups && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={pruneBusy}
                  onClick={() => void handlePrune()}
                >
                  <Scissors size={14} aria-hidden="true" />
                  {pruneBusy ? 'Pruning…' : 'Prune old'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void loadAll()}
                aria-label="Refresh backups"
              >
                <RefreshCw size={14} />
              </button>
            </div>
          </div>

          <div className="panel-body form-stack">
            <ErrorBanner
              tone="info"
              message={
                notice ??
                'Full backup bundles exclude data/encryption/keyring.json by design. Back up your keyring separately in a secure offline location.'
              }
            />

            {canWriteBackups && (
              <form
                onSubmit={(e) => void handleCreateBackup(e)}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 'var(--space-3)',
                  alignItems: 'end',
                }}
              >
                <div className="field">
                  <label htmlFor="bkp-kind" className="field-label">
                    Backup type
                  </label>
                  <select
                    id="bkp-kind"
                    className="select"
                    value={kind}
                    onChange={(e) => setKind(e.target.value as BackupKind)}
                  >
                    <option value="database">SQLite database</option>
                    <option value="full">Full bundle (DB + volumes + config)</option>
                    <option value="volume">Application shared/ volume</option>
                  </select>
                </div>

                {kind === 'volume' && (
                  <div className="field">
                    <label htmlFor="bkp-app" className="field-label">
                      Application
                    </label>
                    <select
                      id="bkp-app"
                      className="select"
                      value={appId}
                      onChange={(e) => setAppId(e.target.value)}
                      required
                    >
                      {apps.length === 0 ? (
                        <option value="">No applications</option>
                      ) : (
                        apps.map((app) => (
                          <option key={app.id} value={app.id}>
                            {app.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                )}

                <div className="field">
                  <label htmlFor="bkp-notes" className="field-label">
                    Notes (optional)
                  </label>
                  <input
                    id="bkp-notes"
                    type="text"
                    className="input"
                    maxLength={200}
                    placeholder="Before upgrade"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </div>

                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={busy || (kind === 'volume' && !appId)}
                >
                  <Archive size={14} aria-hidden="true" />
                  {busy ? 'Creating…' : 'Create backup'}
                </button>
              </form>
            )}

            {loading ? (
              <p className="muted">Loading backups…</p>
            ) : backups.length === 0 ? (
              <p className="muted">No backups recorded yet. Create a database or full backup above.</p>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Backup</th>
                      <th>Kind</th>
                      <th>Status</th>
                      <th>Size</th>
                      <th>SHA-256</th>
                      <th>Created</th>
                      <th style={{ width: 210 }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {backups.map((bkp) => (
                      <tr key={bkp.id}>
                        <td>
                          <div className="mono cell-primary">{bkp.id}</div>
                          {bkp.notes && <div className="muted" style={{ fontSize: 'var(--text-xs)' }}>{bkp.notes}</div>}
                        </td>
                        <td className="mono">{bkp.kind}</td>
                        <td>
                          <StatusBadge
                            tone={getBackupTone(bkp.status)}
                            label={bkp.status}
                            pulse={bkp.status === 'creating'}
                          />
                        </td>
                        <td className="tabular">{formatBytes(bkp.sizeBytes)}</td>
                        <td className="mono muted">
                          {bkp.sha256 ? `${bkp.sha256.slice(0, 12)}…` : '—'}
                        </td>
                        <td className="tabular muted">{formatRelativeTime(bkp.createdAt)}</td>
                        <td>
                          {canWriteBackups && (
                            <div className="row-actions">
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={verifyBusyId === bkp.id}
                                onClick={() => void handleVerify(bkp)}
                              >
                                <CheckCircle2 size={13} aria-hidden="true" />
                                Verify
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  if (bkp.kind === 'volume') {
                                    setRestoringVolume(bkp);
                                  } else {
                                    setOfflineRestoreTarget(bkp);
                                  }
                                }}
                              >
                                <RotateCcw size={13} aria-hidden="true" />
                                Restore
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon btn-sm"
                                aria-label={`Delete backup ${bkp.id}`}
                                onClick={() => setDeletingBackup(bkp)}
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {canReadSettings && updateStatus && (
        <section className="panel" aria-labelledby="updates-heading">
          <div className="panel-header">
            <h2 id="updates-heading" className="panel-title">
              Platform updates
            </h2>
            {canWriteSettings && (
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={updateBusy}
                  onClick={() => void handleCheckUpdates()}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {updateBusy ? 'Checking…' : 'Check for updates'}
                </button>
                {updateStatus.canRollback && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setRollbackOpen(true)}
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    Roll back to {updateStatus.previousRelease}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="panel-body form-stack">
            {updateError && <ErrorBanner message={updateError} />}

            <div className="detail-grid">
              <div>
                <div className="field-label">Current version</div>
                <div className="mono">{updateStatus.currentVersion}</div>
              </div>
              <div>
                <div className="field-label">Install layout</div>
                <div className="mono">{updateStatus.installLayout}</div>
              </div>
              <div>
                <div className="field-label">Signature policy</div>
                <div>{updateStatus.requireSignature ? 'Ed25519 required' : 'Checksum only'}</div>
              </div>
              <div>
                <div className="field-label">Manifest source</div>
                <div>{updateStatus.manifestConfigured ? 'Configured' : 'Not configured'}</div>
              </div>
            </div>

            {updateStatus.installLayout === 'source_checkout' && (
              <ErrorBanner
                tone="info"
                message="Running from a source checkout. Atomic symlink updates and rollback require a versioned_release install created by scripts/install.sh."
              />
            )}

            {updateCheck && (
              <div className="mono muted" style={{ fontSize: 'var(--text-xs)' }}>
                {updateCheck.configured
                  ? updateCheck.updateAvailable
                    ? `Update available: ${updateCheck.currentVersion} -> ${updateCheck.latestVersion}`
                    : `Up to date (${updateCheck.currentVersion})`
                  : updateCheck.reason}
              </div>
            )}

            {updateStatus.installedReleases.length > 0 && (
              <div className="field">
                <div className="field-label">Installed releases</div>
                <div className="row-actions" style={{ flexWrap: 'wrap' }}>
                  {updateStatus.installedReleases.map((rel) => (
                    <span key={rel} className="badge mono">
                      {rel}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      <Modal
        open={offlineRestoreTarget !== null}
        title="Offline restore required"
        onClose={() => setOfflineRestoreTarget(null)}
        footer={
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setOfflineRestoreTarget(null)}
          >
            Done
          </button>
        }
      >
        <div className="form-stack">
          <p style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
            <ShieldAlert size={16} aria-hidden="true" />
            <span>
              Restoring a <strong>{offlineRestoreTarget?.kind}</strong> backup while the server is
              running is blocked to prevent SQLite WAL corruption. Stop MeowDeploy, then run:
            </span>
          </p>
          <div className="code-row">
            <code className="mono">{offlineCommand}</code>
            <CopyButton value={offlineCommand} />
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={restoringVolume !== null}
        title="Restore volume backup"
        message={
          restoringVolume
            ? `Restore volume backup '${restoringVolume.id}'? A safety backup of the current directory will be created first.`
            : ''
        }
        confirmLabel="Restore volume"
        onConfirm={() => void handleRestoreVolume()}
        onCancel={() => setRestoringVolume(null)}
      />

      <ConfirmDialog
        open={deletingBackup !== null}
        title="Delete backup"
        message={
          deletingBackup
            ? `Permanently delete backup '${deletingBackup.id}' and its file on disk?`
            : ''
        }
        confirmLabel="Delete backup"
        danger
        onConfirm={() => void handleDeleteBackup()}
        onCancel={() => setDeletingBackup(null)}
      />

      <ConfirmDialog
        open={rollbackOpen}
        title="Roll back platform release"
        message={
          updateStatus?.previousRelease
            ? `Switch the current release symlink to '${updateStatus.previousRelease}'? A server restart is required afterwards.`
            : ''
        }
        confirmLabel="Roll back"
        danger
        onConfirm={() => void handleRollbackUpdate()}
        onCancel={() => setRollbackOpen(false)}
      />
    </div>
  );
}
