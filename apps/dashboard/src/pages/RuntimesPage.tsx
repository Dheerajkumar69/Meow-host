import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Download, RefreshCw, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { ApiError, formatApiErrorMessage } from '../lib/api-error';
import { formatBytes, formatRelativeTime, shortSha } from '../lib/format';
import type {
  BuildCacheStats,
  RuntimeRecord,
  RuntimeSystemResponse,
} from '../lib/types';

type OfficialRuntimeName = RuntimeSystemResponse['adapters'][number]['runtimeName'];

export function RuntimesPage() {
  const { can } = useAuth();
  const { notify } = useToast();

  const [system, setSystem] = useState<RuntimeSystemResponse | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeRecord[]>([]);
  const [cache, setCache] = useState<BuildCacheStats | null>(null);
  const [cacheNote, setCacheNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Install form
  const [runtimeName, setRuntimeName] = useState<OfficialRuntimeName>('node');
  const [version, setVersion] = useState('22.14.0');
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  // Remove confirmation
  const [removing, setRemoving] = useState<RuntimeRecord | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  // Prune cache modal
  const [pruneOpen, setPruneOpen] = useState(false);
  const [keepCount, setKeepCount] = useState(5);
  const [maxDays, setMaxDays] = useState(14);
  const [pruning, setPruning] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    setCacheNote(null);
    try {
      const [sysRes, rtRes] = await Promise.all([
        api.getRuntimeSystem(signal),
        api.listRuntimes(signal),
      ]);
      setSystem(sysRes);
      setRuntimes(rtRes.items);

      try {
        const cacheRes = await api.getBuildCache(signal);
        setCache(cacheRes);
      } catch (err) {
        if (err instanceof ApiError && err.status === 501) {
          setCache(null);
          setCacheNote(err.message);
        } else if (!(err instanceof DOMException && err.name === 'AbortError')) {
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const downloadableAdapters = system?.adapters.filter((a) => a.supportsOfficialDownload) ?? [];
  const manualAdapters = system?.adapters.filter((a) => !a.supportsOfficialDownload) ?? [];

  const handleInstall = async (event: FormEvent) => {
    event.preventDefault();
    setInstallError(null);
    setInstalling(true);
    try {
      const installed = await api.installRuntime({
        runtimeName,
        version: version.trim(),
      });
      notify(`Installed ${installed.runtimeName}@${installed.version}.`, 'ok');
      await load();
    } catch (err) {
      setInstallError(formatApiErrorMessage(err));
    } finally {
      setInstalling(false);
    }
  };

  const handleRemove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      await api.removeRuntime(removing.id);
      notify(`Removed ${removing.runtimeName}@${removing.version}.`, 'ok');
      setRemoving(null);
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setRemoveBusy(false);
    }
  };

  const handlePrune = async () => {
    setPruning(true);
    try {
      const res = await api.pruneBuildCache({
        keepCount,
        maxAgeMs: maxDays * 86_400_000,
      });
      setPruneOpen(false);
      notify(
        `Pruned ${res.removedCount} cache entry/entries (${formatBytes(res.freedBytes)} freed).`,
        'ok',
      );
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setPruning(false);
    }
  };

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Runtimes & cache</h1>
          <p className="page-subtitle">
            Host tool detection, pinned user-space runtime installs, and build cache management.
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {system && (
        <div className="metrics-strip">
          <div className="metric-cell">
            <span className="metric-label">Host target</span>
            <span className="metric-value mono" style={{ fontSize: 15 }}>
              {system.platform.os}/{system.platform.arch}
            </span>
            <span className="metric-meta mono">{system.platform.target}</span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">C library</span>
            <span className="metric-value">{system.platform.libc}</span>
            <span className="metric-meta tabular">
              {system.platform.glibcVersion ? `glibc ${system.platform.glibcVersion}` : 'version unknown'}
            </span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Managed runtimes</span>
            <span className="metric-value tabular">{runtimes.length}</span>
            <span className="metric-meta">User-space installs</span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Build cache</span>
            <span className="metric-value tabular">
              {cache ? formatBytes(cache.totalBytes) : '—'}
            </span>
            <span className="metric-meta tabular">
              {cache ? `${cache.entryCount} entries` : 'Unavailable'}
            </span>
          </div>
        </div>
      )}

      {can('runtimes:write') && downloadableAdapters.length > 0 && (
        <section className="panel" aria-labelledby="install-rt-heading">
          <div className="panel-header">
            <h2 id="install-rt-heading" className="panel-title">
              Install pinned runtime
            </h2>
          </div>
          <div className="panel-body form-stack">
            {installError && <ErrorBanner message={installError} />}
            <form className="form-grid" onSubmit={(e) => void handleInstall(e)}>
              <div className="field">
                <label htmlFor="rt-name" className="field-label">
                  Runtime
                </label>
                <select
                  id="rt-name"
                  className="select"
                  value={runtimeName}
                  onChange={(e) => setRuntimeName(e.target.value as OfficialRuntimeName)}
                >
                  {downloadableAdapters.map((a) => (
                    <option key={a.runtimeName} value={a.runtimeName}>
                      {a.runtimeName}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="rt-version" className="field-label">
                  Exact pinned semver
                </label>
                <input
                  id="rt-version"
                  className="input mono"
                  value={version}
                  onChange={(e) => setVersion(e.target.value)}
                  placeholder="22.14.0"
                  required
                />
              </div>
              <div className="field-full toolbar">
                <span className="cell-sub">
                  Verified via SHA-256 and post-install smoke check.
                  {manualAdapters.length > 0
                    ? ` ${manualAdapters.map((a) => a.runtimeName).join(', ')} require host detection or custom sources.`
                    : ''}
                </span>
                <button type="submit" className="btn btn-primary btn-sm" disabled={installing}>
                  <Download size={14} aria-hidden="true" />
                  {installing ? 'Installing…' : 'Install runtime'}
                </button>
              </div>
            </form>
          </div>
        </section>
      )}

      <section className="panel" aria-labelledby="managed-rt-heading">
        <div className="panel-header">
          <h2 id="managed-rt-heading" className="panel-title">
            Managed user-space runtimes
          </h2>
        </div>
        {runtimes.length === 0 ? (
          <EmptyState
            title="No managed runtimes installed"
            text="Host-installed tools work automatically. Install a pinned version above when an application needs a specific release."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Runtime</th>
                  <th>Arch</th>
                  <th>Status</th>
                  <th>SHA-256</th>
                  <th>Apps</th>
                  <th>Installed</th>
                  {can('runtimes:write') && <th style={{ width: 64 }} />}
                </tr>
              </thead>
              <tbody>
                {runtimes.map((rt) => (
                  <tr key={rt.id}>
                    <td className="mono cell-primary">
                      {rt.runtimeName}@{rt.version}
                    </td>
                    <td className="mono muted">{rt.arch}</td>
                    <td>
                      <StatusBadge
                        tone={rt.status === 'ready' ? 'ok' : rt.status === 'broken' ? 'danger' : 'warn'}
                        label={rt.status}
                      />
                    </td>
                    <td className="mono muted">{shortSha(rt.sha256)}</td>
                    <td className="tabular">{rt.referencingApps}</td>
                    <td className="tabular muted">{formatRelativeTime(rt.installedAt)}</td>
                    {can('runtimes:write') && (
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon btn-sm"
                          disabled={rt.referencingApps > 0}
                          title={
                            rt.referencingApps > 0
                              ? 'Cannot remove while referenced by an application'
                              : `Remove ${rt.runtimeName}@${rt.version}`
                          }
                          aria-label={`Remove ${rt.runtimeName}@${rt.version}`}
                          onClick={() => setRemoving(rt)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {system && (
        <section className="panel" aria-labelledby="host-tools-heading">
          <div className="panel-header">
            <h2 id="host-tools-heading" className="panel-title">
              Detected host tools
            </h2>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Status</th>
                  <th>Version</th>
                  <th>Path</th>
                </tr>
              </thead>
              <tbody>
                {Object.values(system.tools).map((tool) => (
                  <tr key={tool.name}>
                    <td className="cell-primary">{tool.name}</td>
                    <td>
                      <StatusBadge
                        tone={tool.available ? 'ok' : 'neutral'}
                        label={tool.available ? 'Detected' : 'Missing'}
                      />
                    </td>
                    <td className="mono muted">{tool.version ?? '—'}</td>
                    <td className="mono muted">{tool.path ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="panel" aria-labelledby="cache-heading">
        <div className="panel-header">
          <h2 id="cache-heading" className="panel-title">
            Build cache
          </h2>
          {can('runtimes:write') && cache && (
            <button type="button" className="btn btn-sm" onClick={() => setPruneOpen(true)}>
              Prune cache
            </button>
          )}
        </div>
        {cacheNote ? (
          <div className="panel-body muted">{cacheNote}</div>
        ) : !cache || cache.entries.length === 0 ? (
          <div className="panel-body muted">Build cache is empty.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Label</th>
                  <th>Size</th>
                  <th>Last used</th>
                </tr>
              </thead>
              <tbody>
                {cache.entries.map((entry) => (
                  <tr key={entry.key}>
                    <td className="mono">{shortSha(entry.key)}</td>
                    <td className="muted">{entry.label ?? '—'}</td>
                    <td className="tabular">{formatBytes(entry.sizeBytes)}</td>
                    <td className="tabular muted">{formatRelativeTime(entry.lastAccessedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={removing !== null}
        title="Remove runtime"
        message={
          removing
            ? `Delete managed runtime '${removing.runtimeName}@${removing.version}' from disk?`
            : ''
        }
        confirmLabel="Remove runtime"
        danger
        busy={removeBusy}
        onConfirm={() => void handleRemove()}
        onCancel={() => setRemoving(null)}
      />

      <Modal
        open={pruneOpen}
        title="Prune build cache"
        onClose={pruning ? () => {} : () => setPruneOpen(false)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setPruneOpen(false)} disabled={pruning}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void handlePrune()} disabled={pruning}>
              {pruning ? 'Pruning…' : 'Prune cache'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <div className="field">
            <label htmlFor="prune-keep" className="field-label">
              Keep newest entries
            </label>
            <input
              id="prune-keep"
              type="number"
              min={0}
              max={100}
              className="input tabular"
              value={keepCount}
              onChange={(e) => setKeepCount(Number(e.target.value))}
            />
          </div>
          <div className="field">
            <label htmlFor="prune-days" className="field-label">
              Max age (days)
            </label>
            <input
              id="prune-days"
              type="number"
              min={1}
              max={365}
              className="input tabular"
              value={maxDays}
              onChange={(e) => setMaxDays(Number(e.target.value))}
            />
          </div>
        </div>
      </Modal>
    </>
  );
}
