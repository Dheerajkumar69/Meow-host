import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, KeyRound, Plus, Trash2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatRelativeTime } from '../lib/format';
import type { GitCredentialMetadata, GitProvider, GitProviderInfo } from '../lib/types';
import { ConfirmDialog } from './ConfirmDialog';
import { EmptyState } from './EmptyState';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';

export function GitCredentialsPanel() {
  const { user, can } = useAuth();
  const { notify } = useToast();

  const canWrite = can('apps:write');
  const canDeleteAny = can('settings:write');

  const [credentials, setCredentials] = useState<GitCredentialMetadata[]>([]);
  const [providers, setProviders] = useState<GitProviderInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [provider, setProvider] = useState<GitProvider>('github');
  const [label, setLabel] = useState('');
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [verifyOnSave, setVerifyOnSave] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<GitCredentialMetadata | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [credRes, provRes] = await Promise.all([
        api.listGitCredentials(undefined, signal),
        api.listGitProviders(signal),
      ]);
      setCredentials(credRes.items);
      setProviders(provRes.items);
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

  const activeProviderInfo = providers.find((p) => p.provider === provider) ?? null;

  const resetForm = () => {
    setLabel('');
    setUsername('');
    setSecret('');
    setApiBaseUrl('');
    setVerifyOnSave(true);
    setFormError(null);
  };

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const res = await api.createGitCredential({
        provider,
        label: label.trim(),
        username: username.trim() || null,
        secret,
        apiBaseUrl: apiBaseUrl.trim() || null,
        verify: provider !== 'generic' && verifyOnSave,
      });
      setCredentials((prev) => [res.credential, ...prev]);
      notify(
        res.verification?.warning
          ? `Saved '${res.credential.label}'. ${res.verification.warning}`
          : `Saved ${res.credential.provider} credential '${res.credential.label}'.`,
        'ok',
      );
      resetForm();
      setAddOpen(false);
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleVerify = async (cred: GitCredentialMetadata) => {
    setBusyId(cred.id);
    setError(null);
    try {
      const res = await api.verifyGitCredential(cred.id);
      if (res.valid) {
        notify(
          `Verified '${cred.label}'${res.username ? ` as ${res.username}` : ''}.${
            res.warning ? ` ${res.warning}` : ''
          }`,
          'ok',
        );
      } else {
        setError(res.error ?? `Credential '${cred.label}' failed verification.`);
      }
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
      await api.deleteGitCredential(deleteTarget.id);
      setCredentials((prev) => prev.filter((c) => c.id !== deleteTarget.id));
      notify(`Deleted credential '${deleteTarget.label}'.`, 'ok');
      setDeleteTarget(null);
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
      <section className="panel" aria-labelledby="git-creds-heading">
        <div className="panel-header">
          <div>
            <h2 id="git-creds-heading" className="panel-title">
              Git provider credentials
            </h2>
            <p className="cell-sub" style={{ marginTop: 4 }}>
              Scoped personal or project tokens encrypted at rest with AES-256-GCM. Secrets are never returned after saving.
            </p>
          </div>
          {canWrite && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                resetForm();
                setAddOpen(true);
              }}
            >
              <Plus size={14} aria-hidden="true" />
              Add token
            </button>
          )}
        </div>

        <div className="panel-body">
          {error && <ErrorBanner message={error} onRetry={() => void load()} />}

          {loading ? (
            <p className="muted">Loading credentials…</p>
          ) : credentials.length === 0 ? (
            <EmptyState
              icon={<KeyRound size={20} />}
              title="No Git credentials stored"
              text="Add a scoped GitHub, GitLab, or Bitbucket token to browse private repositories, list branches, and post commit statuses."
            />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Label</th>
                    <th>Provider</th>
                    <th>Account</th>
                    <th>Scopes</th>
                    <th>Last used</th>
                    <th className="table-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {credentials.map((cred) => {
                    const canDelete =
                      canDeleteAny || (cred.createdBy !== null && cred.createdBy === user?.id);
                    return (
                      <tr key={cred.id}>
                        <td style={{ fontWeight: 500 }}>{cred.label}</td>
                        <td>
                          <span className="badge badge-neutral">{cred.provider}</span>
                        </td>
                        <td className="mono">{cred.username ?? '—'}</td>
                        <td>
                          {cred.scopes.length > 0 ? (
                            <span className="mono cell-sub">{cred.scopes.join(', ')}</span>
                          ) : (
                            <span className="cell-sub">Not reported</span>
                          )}
                        </td>
                        <td className="tabular cell-sub">
                          {cred.lastUsedAt ? formatRelativeTime(cred.lastUsedAt) : 'Never'}
                        </td>
                        <td className="table-actions">
                          <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                            {cred.provider !== 'generic' && canWrite && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busyId === cred.id}
                                onClick={() => void handleVerify(cred)}
                              >
                                <CheckCircle2 size={13} aria-hidden="true" />
                                Verify
                              </button>
                            )}
                            {canDelete && (
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-sm"
                                disabled={busyId === cred.id}
                                onClick={() => setDeleteTarget(cred)}
                                aria-label={`Delete ${cred.label}`}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                Delete
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {providers.length > 0 && (
        <section className="panel" aria-labelledby="git-scopes-heading">
          <div className="panel-header">
            <h2 id="git-scopes-heading" className="panel-title">
              Minimal token scopes
            </h2>
          </div>
          <div className="panel-body">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Scope</th>
                    <th>Access</th>
                    <th>Purpose</th>
                  </tr>
                </thead>
                <tbody>
                  {providers.flatMap((info) =>
                    info.requiredScopes.map((scope) => (
                      <tr key={`${info.provider}-${scope.name}`}>
                        <td>
                          <span className="badge badge-neutral">{info.provider}</span>
                        </td>
                        <td className="mono">{scope.name}</td>
                        <td>{scope.access}</td>
                        <td className="cell-sub">{scope.purpose}</td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      <Modal
        open={addOpen}
        title="Add Git provider token"
        onClose={() => {
          if (!saving) setAddOpen(false);
        }}
      >
        <form className="form-stack" onSubmit={(e) => void handleAdd(e)}>
          {formError && <ErrorBanner message={formError} />}

          <div className="form-grid">
            <div className="field">
              <label htmlFor="gcred-provider" className="field-label">
                Provider
              </label>
              <select
                id="gcred-provider"
                className="input"
                value={provider}
                onChange={(e) => setProvider(e.target.value as GitProvider)}
                disabled={saving}
              >
                <option value="github">GitHub</option>
                <option value="gitlab">GitLab</option>
                <option value="bitbucket">Bitbucket</option>
                <option value="generic">Generic HTTPS Git</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="gcred-label" className="field-label">
                Label
              </label>
              <input
                id="gcred-label"
                className="input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Deploy bot (read-only)"
                required
                disabled={saving}
              />
            </div>

            <div className="field">
              <label htmlFor="gcred-username" className="field-label">
                Username {provider === 'bitbucket' ? '(app passwords)' : '(optional)'}
              </label>
              <input
                id="gcred-username"
                className="input mono"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={provider === 'gitlab' ? 'oauth2' : 'x-access-token'}
                disabled={saving}
              />
            </div>

            <div className="field">
              <label htmlFor="gcred-api" className="field-label">
                Custom HTTPS API URL (optional)
              </label>
              <input
                id="gcred-api"
                className="input mono"
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
                placeholder={activeProviderInfo?.defaultApiBaseUrl ?? 'https://git.example.com/api/v4'}
                disabled={saving || provider === 'generic'}
              />
            </div>

            <div className="field field-full">
              <label htmlFor="gcred-secret" className="field-label">
                Access token
              </label>
              <input
                id="gcred-secret"
                type="password"
                autoComplete="off"
                className="input mono"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                required
                minLength={6}
                disabled={saving}
              />
              {activeProviderInfo && (
                <span className="field-hint">
                  Recommended scopes:{' '}
                  {activeProviderInfo.requiredScopes
                    .map((s) => `${s.name} (${s.access})`)
                    .join(', ')}
                </span>
              )}
            </div>

            {provider !== 'generic' && (
              <div className="field field-full">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={verifyOnSave}
                    onChange={(e) => setVerifyOnSave(e.target.checked)}
                    disabled={saving}
                  />
                  <span>Verify token against provider API before saving</span>
                </label>
              </div>
            )}
          </div>

          <div className="toolbar" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAddOpen(false)}
              disabled={saving}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Saving…' : 'Save token'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete Git credential"
        message={
          deleteTarget
            ? `Delete '${deleteTarget.label}'? Repositories linked to this token will lose private clone access and commit status reporting until another token is assigned.`
            : ''
        }
        confirmLabel="Delete token"
        danger
        busy={deleteTarget !== null && busyId === deleteTarget.id}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
