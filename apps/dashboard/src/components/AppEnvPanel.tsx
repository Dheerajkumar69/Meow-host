import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Lock, Plus, Trash2, Upload } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { EmptyState } from './EmptyState';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { parseDotenvText } from '../lib/dotenv';
import { formatRelativeTime } from '../lib/format';
import type { EnvironmentName, EnvScope, EnvVarMetadata } from '../lib/types';

export function AppEnvPanel({ appId }: { appId: string }) {
  const { can } = useAuth();
  const { notify } = useToast();

  const [environment, setEnvironment] = useState<EnvironmentName>('production');
  const [scopeFilter, setScopeFilter] = useState<'all' | EnvScope>('all');
  const [items, setItems] = useState<EnvVarMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Single variable form
  const [keyInput, setKeyInput] = useState('');
  const [valueInput, setValueInput] = useState('');
  const [scopeInput, setScopeInput] = useState<EnvScope>('runtime');
  const [isSecretInput, setIsSecretInput] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Bulk import modal
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [bulkScope, setBulkScope] = useState<EnvScope>('runtime');
  const [bulkSecret, setBulkSecret] = useState(true);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkApiError, setBulkApiError] = useState<string | null>(null);

  // Delete confirmation
  const [deleting, setDeleting] = useState<EnvVarMetadata | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.listAppEnv(
        appId,
        {
          environment,
          ...(scopeFilter !== 'all' ? { scope: scopeFilter } : {}),
        },
        signal,
      );
      setItems(res.items);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [appId, environment, scopeFilter]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const parsedBulk = useMemo(() => parseDotenvText(bulkText), [bulkText]);

  const handleSaveOne = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const trimmedKey = keyInput.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedKey)) {
      setFormError('Key must start with a letter or underscore and contain only letters, numbers, and underscores.');
      return;
    }

    setSaving(true);
    try {
      await api.setAppEnv(appId, {
        key: trimmedKey,
        value: valueInput,
        environment,
        scope: scopeInput,
        isSecret: isSecretInput,
      });
      setKeyInput('');
      setValueInput('');
      notify(`Saved ${trimmedKey} (${environment}/${scopeInput}).`, 'ok');
      await load();
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleBulkImport = async () => {
    setBulkApiError(null);
    if (parsedBulk.errors.length > 0 || parsedBulk.entries.length === 0) {
      return;
    }
    setBulkBusy(true);
    try {
      const res = await api.bulkSetAppEnv(
        appId,
        parsedBulk.entries.map((entry) => ({
          key: entry.key,
          value: entry.value,
          environment,
          scope: bulkScope,
          isSecret: bulkSecret,
        })),
      );
      setBulkOpen(false);
      setBulkText('');
      notify(`Saved ${res.items.length} variable(s) in ${environment}/${bulkScope}.`, 'ok');
      await load();
    } catch (err) {
      setBulkApiError(formatApiErrorMessage(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api.deleteAppEnv(appId, deleting.environment, deleting.scope, deleting.key);
      notify(`Deleted ${deleting.key}.`, 'ok');
      setDeleting(null);
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
      <ErrorBanner
        tone="info"
        message="Stored values are encrypted at rest and never sent back to the browser. Runtime variables are excluded from builds by default; redeploy or restart after changing values. Under single-UID mode, build scripts running as the same Unix user are not strongly isolated from host files."
      />

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {can('env:write') && (
        <section className="panel" aria-labelledby="add-env-heading">
          <div className="panel-header">
            <h2 id="add-env-heading" className="panel-title">
              Add or replace variable
            </h2>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setBulkApiError(null);
                setBulkOpen(true);
              }}
            >
              <Upload size={14} aria-hidden="true" />
              Import .env
            </button>
          </div>
          <div className="panel-body">
            <form className="form-grid" onSubmit={(e) => void handleSaveOne(e)}>
              {formError && (
                <div className="field-full">
                  <ErrorBanner message={formError} />
                </div>
              )}
              <div className="field">
                <label htmlFor="env-key" className="field-label">
                  Key
                </label>
                <input
                  id="env-key"
                  className="input mono"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder="DATABASE_URL"
                  maxLength={128}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="env-scope" className="field-label">
                  Scope
                </label>
                <select
                  id="env-scope"
                  className="select"
                  value={scopeInput}
                  onChange={(e) => setScopeInput(e.target.value as EnvScope)}
                >
                  <option value="runtime">Runtime (app process only)</option>
                  <option value="build">Build (build command only)</option>
                </select>
              </div>
              <div className="field field-full">
                <label htmlFor="env-value" className="field-label">
                  Value
                </label>
                <input
                  id="env-value"
                  type={isSecretInput ? 'password' : 'text'}
                  className="input mono"
                  value={valueInput}
                  onChange={(e) => setValueInput(e.target.value)}
                  placeholder={isSecretInput ? 'Enter secret value' : 'Enter value'}
                  autoComplete="off"
                />
              </div>
              <div className="field-full toolbar">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={isSecretInput}
                    onChange={(e) => setIsSecretInput(e.target.checked)}
                  />
                  <span>Mark as secret (masked input and redacted logs)</span>
                </label>
                <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                  <Plus size={14} aria-hidden="true" />
                  {saving ? 'Saving…' : 'Save variable'}
                </button>
              </div>
            </form>
          </div>
        </section>
      )}

      <section className="panel" aria-labelledby="env-list-heading">
        <div className="panel-header">
          <div className="toolbar-group">
            <h2 id="env-list-heading" className="panel-title">
              Variables
            </h2>
            <select
              className="select"
              aria-label="Filter environment"
              value={environment}
              onChange={(e) => setEnvironment(e.target.value as EnvironmentName)}
            >
              <option value="production">Production</option>
              <option value="preview">Preview</option>
              <option value="development">Development</option>
            </select>
            <select
              className="select"
              aria-label="Filter scope"
              value={scopeFilter}
              onChange={(e) => setScopeFilter(e.target.value as 'all' | EnvScope)}
            >
              <option value="all">All scopes</option>
              <option value="runtime">Runtime</option>
              <option value="build">Build</option>
            </select>
          </div>
          <span className="cell-sub tabular">{items.length} keys</span>
        </div>

        {loading && items.length === 0 ? (
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '50%' }} />
            <div className="skeleton" style={{ width: '70%' }} />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Lock size={22} />}
            title={`No variables in ${environment}`}
            text="Add a variable above or paste an existing .env file to store encrypted configuration."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Scope</th>
                  <th>Value</th>
                  <th>Version</th>
                  <th>Updated</th>
                  {can('env:write') && <th style={{ width: 64 }} />}
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className="mono cell-primary">{item.key}</td>
                    <td>
                      <span className={`badge ${item.scope === 'runtime' ? 'badge-accent' : 'badge-neutral'}`}>
                        {item.scope}
                      </span>
                    </td>
                    <td className="muted">
                      {item.isSecret ? 'Encrypted secret (hidden)' : 'Encrypted value (hidden)'}
                    </td>
                    <td className="tabular muted">v{item.version}</td>
                    <td className="tabular muted">{formatRelativeTime(item.updatedAt)}</td>
                    {can('env:write') && (
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon btn-sm"
                          aria-label={`Delete ${item.key}`}
                          onClick={() => setDeleting(item)}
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

      <Modal
        open={bulkOpen}
        title={`Import .env into ${environment}`}
        onClose={bulkBusy ? () => {} : () => setBulkOpen(false)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setBulkOpen(false)} disabled={bulkBusy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={bulkBusy || parsedBulk.errors.length > 0 || parsedBulk.entries.length === 0}
              onClick={() => void handleBulkImport()}
            >
              {bulkBusy
                ? 'Importing…'
                : `Import ${parsedBulk.entries.length} variable${parsedBulk.entries.length === 1 ? '' : 's'}`}
            </button>
          </>
        }
      >
        <div className="form-stack">
          {bulkApiError && <ErrorBanner message={bulkApiError} />}

          <div className="form-grid">
            <div className="field">
              <label htmlFor="bulk-scope" className="field-label">
                Target scope
              </label>
              <select
                id="bulk-scope"
                className="select"
                value={bulkScope}
                onChange={(e) => setBulkScope(e.target.value as EnvScope)}
              >
                <option value="runtime">Runtime</option>
                <option value="build">Build</option>
              </select>
            </div>
            <div className="field" style={{ justifyContent: 'flex-end', paddingBottom: 8 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={bulkSecret}
                  onChange={(e) => setBulkSecret(e.target.checked)}
                />
                <span>Mark all as secret</span>
              </label>
            </div>
          </div>

          <div className="field">
            <label htmlFor="bulk-text" className="field-label">
              Paste KEY=VALUE lines
            </label>
            <textarea
              id="bulk-text"
              className="textarea mono"
              style={{ minHeight: 160 }}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              placeholder={'PORT=3000\nAPI_KEY="replace-me"\n# Comments are skipped'}
            />
            <span className="field-hint">
              Supports comments, export prefixes, quoted values, and up to 100 entries per import.
            </span>
          </div>

          {parsedBulk.errors.length > 0 && (
            <ErrorBanner
              message={parsedBulk.errors
                .slice(0, 4)
                .map((err) => `Line ${err.lineNumber}: ${err.message}`)
                .join(' ')}
            />
          )}

          {parsedBulk.entries.length > 0 && parsedBulk.errors.length === 0 && (
            <p className="cell-sub">
              Ready to upsert {parsedBulk.entries.length} key(s):{' '}
              <span className="mono">
                {parsedBulk.entries.slice(0, 8).map((e) => e.key).join(', ')}
                {parsedBulk.entries.length > 8 ? '…' : ''}
              </span>
            </p>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={deleting !== null}
        title="Delete environment variable"
        message={
          deleting
            ? `Delete '${deleting.key}' from ${deleting.environment}/${deleting.scope}? Redeploy or restart the app for changes to take effect.`
            : ''
        }
        confirmLabel="Delete variable"
        danger
        busy={deleteBusy}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
