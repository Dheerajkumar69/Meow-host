import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Database, HeartPulse, Plus, Save, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { Modal } from '../components/Modal';
import { CapabilityBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatBytes, formatRelativeTime } from '../lib/format';
import type { ManagedService, ServiceAdapterProbe } from '../lib/types';

export function ServicesPage() {
  const { can } = useAuth();
  const { notify } = useToast();
  const canWrite = can('apps:write');

  const [adapters, setAdapters] = useState<ServiceAdapterProbe[]>([]);
  const [services, setServices] = useState<ManagedService[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [engine, setEngine] = useState<ManagedService['engine']>('sqlite');
  const [mode, setMode] = useState<ManagedService['mode']>('native_user_space');
  const [connectionUrl, setConnectionUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ManagedService | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [adRes, svcRes] = await Promise.all([
        api.listServiceAdapters(signal),
        api.listServices(undefined, signal),
      ]);
      setAdapters(adRes.items);
      setServices(svcRes.items);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(formatApiErrorMessage(err));
      }
    } finally {
      setLoading(false);
    }
  }, []);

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
      const res = await api.createService({
        name: name.trim(),
        engine,
        mode,
        connectionUrl: mode === 'native_user_space' ? null : connectionUrl.trim(),
      });
      setServices((prev) => [res.service, ...prev]);
      setCreateOpen(false);
      setName('');
      setConnectionUrl('');
      notify(`Created ${res.service.engine} service '${res.service.name}'.`, 'ok');
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleHealth = async (svc: ManagedService) => {
    setBusyId(svc.id);
    try {
      const res = await api.checkServiceHealth(svc.id);
      notify(res.message, res.healthy ? 'ok' : 'error');
      void load();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBackup = async (svc: ManagedService) => {
    setBusyId(svc.id);
    try {
      const res = await api.backupService(svc.id);
      notify(`Verified backup saved (${formatBytes(res.sizeBytes)}).`, 'ok');
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await api.deleteService(deleteTarget.id, false);
      setServices((prev) => prev.filter((s) => s.id !== deleteTarget.id));
      setDeleteTarget(null);
      notify(`Removed service '${deleteTarget.name}' (data preserved on disk if native).`, 'ok');
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Databases &amp; services</h1>
          <p className="page-subtitle">
            Native user-space SQLite instances and encrypted connections to external PostgreSQL, Redis, or other databases.
          </p>
        </div>
        {canWrite && (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            Add service
          </button>
        )}
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">Managed services</h2>
          </div>
          <div className="panel-body">
            {loading ? (
              <p className="muted">Loading services…</p>
            ) : services.length === 0 ? (
              <EmptyState
                icon={<Database size={20} />}
                title="No services configured"
                text="Create a private user-space SQLite database or store an encrypted external database URL."
              />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Engine &amp; mode</th>
                      <th>Health</th>
                      <th>Checked</th>
                      <th className="table-actions">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {services.map((svc) => (
                      <tr key={svc.id}>
                        <td style={{ fontWeight: 500 }}>{svc.name}</td>
                        <td>
                          <span className="badge badge-neutral">{svc.engine}</span>{' '}
                          <span className="cell-sub">{svc.mode}</span>
                        </td>
                        <td>
                          <StatusBadge
                            tone={svc.lastHealthStatus === 'healthy' ? 'ok' : svc.lastHealthStatus === 'unhealthy' ? 'danger' : 'neutral'}
                            label={svc.lastHealthStatus ?? svc.status}
                          />
                        </td>
                        <td className="tabular cell-sub">
                          {svc.lastHealthAt ? formatRelativeTime(svc.lastHealthAt) : 'Never'}
                        </td>
                        <td className="table-actions">
                          <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                            <button type="button" className="btn btn-sm" disabled={busyId === svc.id} onClick={() => void handleHealth(svc)}>
                              <HeartPulse size={13} aria-hidden="true" />
                              Check
                            </button>
                            {svc.engine === 'sqlite' && svc.mode === 'native_user_space' && canWrite && (
                              <button type="button" className="btn btn-sm" disabled={busyId === svc.id} onClick={() => void handleBackup(svc)}>
                                <Save size={13} aria-hidden="true" />
                                Backup
                              </button>
                            )}
                            {canWrite && (
                              <button type="button" className="btn btn-danger-outline btn-sm" onClick={() => setDeleteTarget(svc)}>
                                <Trash2 size={13} aria-hidden="true" />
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
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">Host adapter compatibility</h2>
          </div>
          <div className="panel-body">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Engine</th>
                    <th>Native user-space</th>
                    <th>Binary / version</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {adapters.map((a) => (
                    <tr key={a.engine}>
                      <td style={{ fontWeight: 500 }}>{a.engine}</td>
                      <td>
                        <CapabilityBadge
                          status={a.nativeStatus === 'AVAILABLE_WITH_CONFIGURATION' ? 'AVAILABLE_WITH_CONFIGURATION' : a.nativeStatus === 'AVAILABLE' ? 'AVAILABLE' : 'UNSUPPORTED'}
                        />
                      </td>
                      <td className="mono cell-sub">{a.version ?? a.binaryPath ?? 'Not installed'}</td>
                      <td className="cell-sub">{a.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <Modal open={createOpen} title="Add database or service" onClose={() => !saving && setCreateOpen(false)}>
        <form className="form-stack" onSubmit={(e) => void handleCreate(e)}>
          {formError && <ErrorBanner message={formError} />}
          <div className="form-grid">
            <div className="field">
              <label htmlFor="svc-name" className="field-label">Name</label>
              <input id="svc-name" className="input mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="app-db" required disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="svc-engine" className="field-label">Engine</label>
              <select
                id="svc-engine"
                className="input"
                value={engine}
                onChange={(e) => {
                  const next = e.target.value as ManagedService['engine'];
                  setEngine(next);
                  setMode(next === 'sqlite' ? 'native_user_space' : 'external');
                }}
                disabled={saving}
              >
                <option value="sqlite">SQLite (native user-space)</option>
                <option value="postgres">PostgreSQL</option>
                <option value="redis">Redis / Valkey</option>
                <option value="external">Generic external service</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="svc-mode" className="field-label">Mode</label>
              <select id="svc-mode" className="input" value={mode} onChange={(e) => setMode(e.target.value as ManagedService['mode'])} disabled={saving}>
                <option value="native_user_space">Native user-space</option>
                <option value="external">External connection</option>
                <option value="admin_provisioned">Admin-provisioned</option>
              </select>
            </div>
            {mode !== 'native_user_space' && (
              <div className="field field-full">
                <label htmlFor="svc-url" className="field-label">Connection URL (encrypted at rest)</label>
                <input id="svc-url" type="password" className="input mono" value={connectionUrl} onChange={(e) => setConnectionUrl(e.target.value)} placeholder="postgres://user:pass@host:5432/db" required disabled={saving} />
              </div>
            )}
          </div>
          <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-sm" onClick={() => setCreateOpen(false)}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Creating…' : 'Create service'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Remove service"
        message={deleteTarget ? `Remove service '${deleteTarget.name}'? Native SQLite files stay on disk until removed manually.` : ''}
        confirmLabel="Remove service"
        danger
        busy={deleteTarget !== null && busyId === deleteTarget.id}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}
