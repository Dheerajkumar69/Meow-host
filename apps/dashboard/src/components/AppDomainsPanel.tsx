import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Globe, Plus, ShieldCheck, Star, Trash2 } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { CopyButton } from './CopyButton';
import { EmptyState } from './EmptyState';
import { ErrorBanner } from './ErrorBanner';
import { StatusBadge } from './StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import type { DnsVerificationResult, DomainRecord, EnvironmentName } from '../lib/types';

function verificationRecordName(hostname: string): string {
  const clean = hostname.startsWith('*.') ? hostname.slice(2) : hostname;
  return `_meowdeploy.${clean}`;
}

export function AppDomainsPanel({ appId }: { appId: string }) {
  const { can } = useAuth();
  const { subscribe } = useWs();
  const { notify } = useToast();

  const [domains, setDomains] = useState<DomainRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hostname, setHostname] = useState('');
  const [environment, setEnvironment] = useState<EnvironmentName>('production');
  const [isPrimary, setIsPrimary] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [lastVerification, setLastVerification] = useState<Record<string, DnsVerificationResult>>({});
  const [deleting, setDeleting] = useState<DomainRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.listAppDomains(appId, signal);
      setDomains(res.items);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [appId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const unsub = subscribe('domain.status_changed', { appId }, () => void load());
    return () => unsub();
  }, [appId, subscribe, load]);

  const handleAttach = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      const res = await api.attachDomain(appId, {
        hostname: hostname.trim(),
        environment,
        isPrimary,
      });
      setHostname('');
      setIsPrimary(false);
      notify(`Attached domain ${res.domain.hostname}.`, 'ok');
      await load();
    } catch (err) {
      setFormError(formatApiErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerify = async (domain: DomainRecord) => {
    setVerifyingId(domain.id);
    try {
      const res = await api.verifyDomain(domain.id);
      setLastVerification((prev) => ({ ...prev, [domain.id]: res.verification }));
      notify(
        res.verification.ownershipVerified
          ? `Verified DNS ownership for ${domain.hostname}.`
          : `DNS verification for ${domain.hostname} did not pass yet.`,
        res.verification.ownershipVerified ? 'ok' : 'info',
      );
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setVerifyingId(null);
    }
  };

  const handleSetPrimary = async (domain: DomainRecord) => {
    try {
      await api.setPrimaryDomain(domain.id);
      notify(`Marked ${domain.hostname} as primary.`, 'ok');
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api.deleteDomain(deleting.id);
      notify(`Deleted domain ${deleting.hostname}.`, 'ok');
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
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {can('domains:write') && (
        <section className="panel" aria-labelledby="attach-domain-heading">
          <div className="panel-header">
            <h2 id="attach-domain-heading" className="panel-title">
              Attach domain
            </h2>
            <Link to="/domains" className="btn btn-ghost btn-sm">
              Manage all domains & TLS
            </Link>
          </div>
          <div className="panel-body">
            <form className="form-grid" onSubmit={(e) => void handleAttach(e)}>
              {formError && (
                <div className="field-full">
                  <ErrorBanner message={formError} />
                </div>
              )}
              <div className="field">
                <label htmlFor="app-domain-host" className="field-label">
                  Hostname
                </label>
                <input
                  id="app-domain-host"
                  className="input mono"
                  value={hostname}
                  onChange={(e) => setHostname(e.target.value)}
                  placeholder="app.example.com"
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="app-domain-env" className="field-label">
                  Environment
                </label>
                <select
                  id="app-domain-env"
                  className="select"
                  value={environment}
                  onChange={(e) => setEnvironment(e.target.value as EnvironmentName)}
                >
                  <option value="production">Production</option>
                  <option value="preview">Preview</option>
                  <option value="development">Development</option>
                </select>
              </div>
              <div className="field-full toolbar">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={isPrimary}
                    onChange={(e) => setIsPrimary(e.target.checked)}
                  />
                  <span>Set as primary domain</span>
                </label>
                <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
                  <Plus size={14} aria-hidden="true" />
                  {submitting ? 'Attaching…' : 'Attach domain'}
                </button>
              </div>
            </form>
          </div>
        </section>
      )}

      <section className="panel" aria-labelledby="app-domains-list">
        <div className="panel-header">
          <h2 id="app-domains-list" className="panel-title">
            Attached domains
          </h2>
          <span className="cell-sub tabular">{domains.length} total</span>
        </div>

        {loading && domains.length === 0 ? (
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '50%' }} />
          </div>
        ) : domains.length === 0 ? (
          <EmptyState
            icon={<Globe size={22} />}
            title="No domains attached"
            text="Attach a hostname above to route traffic through the user-space ingress or configure an upstream reverse proxy."
          />
        ) : (
          <div className="panel-body form-stack" style={{ gap: 'var(--space-4)' }}>
            {domains.map((domain) => {
              const verification = lastVerification[domain.id];
              const txtName = verificationRecordName(domain.hostname);
              return (
                <div
                  key={domain.id}
                  style={{
                    paddingBottom: 'var(--space-4)',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div className="toolbar">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="mono cell-primary">{domain.hostname}</span>
                      {domain.isPrimary && <span className="badge badge-accent">Primary</span>}
                      <span className="badge badge-neutral">{domain.environment}</span>
                      <StatusBadge
                        tone={
                          domain.dnsStatus === 'verified'
                            ? 'ok'
                            : domain.dnsStatus === 'failed'
                              ? 'danger'
                              : 'warn'
                        }
                        label={`DNS: ${domain.dnsStatus}`}
                      />
                      <StatusBadge
                        tone={domain.routingStatus === 'active' ? 'ok' : 'neutral'}
                        label={`Route: ${domain.routingStatus}`}
                      />
                    </div>
                    {can('domains:write') && (
                      <div className="toolbar-group">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={verifyingId === domain.id}
                          onClick={() => void handleVerify(domain)}
                        >
                          <ShieldCheck size={14} aria-hidden="true" />
                          {verifyingId === domain.id ? 'Checking…' : 'Verify DNS'}
                        </button>
                        {!domain.isPrimary && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleSetPrimary(domain)}
                          >
                            <Star size={14} aria-hidden="true" />
                            Set primary
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-icon btn-sm"
                          aria-label={`Delete ${domain.hostname}`}
                          onClick={() => setDeleting(domain)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    )}
                  </div>

                  {domain.verificationToken && domain.dnsStatus !== 'verified' && (
                    <div className="form-stack" style={{ gap: 6 }}>
                      <span className="cell-sub">Add this DNS TXT record to verify ownership:</span>
                      <div className="inline-code-row">
                        <span className="cell-sub">Name:</span>
                        <span className="inline-code-pill">{txtName}</span>
                        <CopyButton value={txtName} label="Copy name" />
                      </div>
                      <div className="inline-code-row">
                        <span className="cell-sub">Value:</span>
                        <span className="inline-code-pill">{domain.verificationToken}</span>
                        <CopyButton value={domain.verificationToken} label="Copy value" />
                      </div>
                    </div>
                  )}

                  {verification && (
                    <p className="cell-sub">
                      {verification.routingNote}
                      {verification.errors.length > 0 ? ` (${verification.errors.join(' ')})` : ''}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={deleting !== null}
        title="Delete domain"
        message={deleting ? `Detach '${deleting.hostname}' and delete its certificate?` : ''}
        confirmLabel="Delete domain"
        danger
        busy={deleteBusy}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
