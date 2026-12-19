import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Globe, RefreshCw, Shield, ShieldCheck, Trash2 } from 'lucide-react';
import { CertificateModal } from '../components/CertificateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { CapabilityBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatTimestamp } from '../lib/format';
import type {
  Application,
  CertificateRecord,
  DomainRecord,
  TlsCapabilityReport,
} from '../lib/types';

export function DomainsPage() {
  const { can } = useAuth();
  const { subscribe } = useWs();
  const { notify } = useToast();

  const [domains, setDomains] = useState<DomainRecord[]>([]);
  const [certs, setCerts] = useState<CertificateRecord[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [tlsCaps, setTlsCaps] = useState<TlsCapabilityReport | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [certDomain, setCertDomain] = useState<DomainRecord | null>(null);
  const [deleting, setDeleting] = useState<DomainRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [checkingExpiries, setCheckingExpiries] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const [domRes, certRes, appRes, capRes] = await Promise.all([
        api.listDomains(signal),
        api.listCertificates(signal),
        can('apps:read') ? api.listApps({ page: 1, limit: 100 }, signal) : Promise.resolve(null),
        can('settings:read') ? api.getTlsCapabilities(signal) : Promise.resolve(null),
      ]);
      setDomains(domRes.items);
      setCerts(certRes.items);
      if (appRes) setApps(appRes.items);
      setTlsCaps(capRes);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [can]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    let timer: number | null = null;
    const scheduleReload = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void load();
      }, 250);
    };
    const u1 = subscribe('domain.status_changed', {}, scheduleReload);
    const u2 = subscribe('certificate.status_changed', {}, scheduleReload);
    const u3 = subscribe('certificate.expiring', {}, scheduleReload);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      u1();
      u2();
      u3();
    };
  }, [subscribe, load]);

  const appById = useMemo(() => new Map(apps.map((a) => [a.id, a])), [apps]);
  const certByDomainId = useMemo(() => new Map(certs.map((c) => [c.domainId, c])), [certs]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return domains;
    return domains.filter((d) => {
      const appName = appById.get(d.applicationId)?.name ?? '';
      return d.hostname.toLowerCase().includes(q) || appName.toLowerCase().includes(q);
    });
  }, [domains, search, appById]);

  const handleVerify = async (domain: DomainRecord) => {
    setVerifyingId(domain.id);
    try {
      const res = await api.verifyDomain(domain.id);
      notify(
        res.verification.ownershipVerified
          ? `Verified DNS ownership for ${domain.hostname}.`
          : `DNS check did not pass for ${domain.hostname}.`,
        res.verification.ownershipVerified ? 'ok' : 'info',
      );
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setVerifyingId(null);
    }
  };

  const handleCheckExpiries = async () => {
    setCheckingExpiries(true);
    try {
      const summary = await api.checkCertificateExpiries(true);
      notify(
        `Checked ${summary.checked} cert(s): ${summary.renewed.length} renewed, ${summary.expiring.length} expiring, ${summary.expired.length} expired.`,
        summary.renewalFailed.length > 0 ? 'info' : 'ok',
      );
      await load();
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setCheckingExpiries(false);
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
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Domains & TLS</h1>
          <p className="page-subtitle">
            Manage custom hostnames, DNS ownership verification, and TLS certificates.
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {can('settings:write') && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={checkingExpiries}
              onClick={() => void handleCheckExpiries()}
            >
              <Shield size={14} aria-hidden="true" />
              {checkingExpiries ? 'Checking…' : 'Check expiries'}
            </button>
          )}
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <section className="panel" aria-labelledby="domains-list-heading">
        <div className="panel-header">
          <input
            type="search"
            className="input"
            style={{ width: 260, maxWidth: '100%', height: 34, minHeight: 34, fontSize: 13 }}
            aria-label="Filter domains"
            placeholder="Filter by hostname or app…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <span className="cell-sub tabular">
            Showing {filtered.length} of {domains.length}
          </span>
        </div>

        {loading && domains.length === 0 ? (
          <div className="panel-body form-stack">
            <div className="skeleton" style={{ width: '50%' }} />
            <div className="skeleton" style={{ width: '70%' }} />
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Globe size={24} />}
            title={domains.length === 0 ? 'No domains attached yet' : 'No matching domains'}
            text={
              domains.length === 0
                ? 'Open any application and switch to its Domains tab to attach a hostname.'
                : 'Try a different search filter.'
            }
            action={
              domains.length === 0 ? (
                <Link to="/apps" className="btn btn-primary btn-sm">
                  Go to applications
                </Link>
              ) : undefined
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Hostname</th>
                  <th>Application</th>
                  <th>DNS</th>
                  <th>Route</th>
                  <th>TLS certificate</th>
                  <th style={{ width: 220 }} />
                </tr>
              </thead>
              <tbody>
                {filtered.map((domain) => {
                  const cert = certByDomainId.get(domain.id);
                  const app = appById.get(domain.applicationId);
                  return (
                    <tr key={domain.id}>
                      <td>
                        <div className="mono cell-primary">{domain.hostname}</div>
                        <div className="cell-sub">
                          {domain.environment}
                          {domain.isPrimary ? ' · primary' : ''}
                          {domain.isWildcard ? ' · wildcard' : ''}
                        </div>
                      </td>
                      <td>
                        <Link to={`/apps/${domain.applicationId}?tab=domains`}>
                          {app?.name ?? domain.applicationId}
                        </Link>
                      </td>
                      <td>
                        <StatusBadge
                          tone={
                            domain.dnsStatus === 'verified'
                              ? 'ok'
                              : domain.dnsStatus === 'failed'
                                ? 'danger'
                                : 'warn'
                          }
                          label={domain.dnsStatus}
                        />
                      </td>
                      <td>
                        <StatusBadge
                          tone={domain.routingStatus === 'active' ? 'ok' : 'neutral'}
                          label={domain.routingStatus}
                        />
                      </td>
                      <td>
                        {cert ? (
                          <div>
                            <StatusBadge
                              tone={
                                cert.status === 'active'
                                  ? 'ok'
                                  : cert.status === 'expiring'
                                    ? 'warn'
                                    : cert.status === 'expired' || cert.status === 'failed'
                                      ? 'danger'
                                      : 'neutral'
                              }
                              label={`${cert.provider} · ${cert.status}`}
                            />
                            {cert.expiresAt && (
                              <div className="cell-sub tabular">Exp {formatTimestamp(cert.expiresAt)}</div>
                            )}
                          </div>
                        ) : (
                          <span className="muted">Not configured</span>
                        )}
                      </td>
                      <td>
                        <div className="toolbar-group" style={{ justifyContent: 'flex-end' }}>
                          {can('domains:write') && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={verifyingId === domain.id}
                              onClick={() => void handleVerify(domain)}
                            >
                              <ShieldCheck size={13} aria-hidden="true" />
                              {verifyingId === domain.id ? 'Checking…' : 'Verify'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setCertDomain(domain)}
                          >
                            TLS
                          </button>
                          {can('domains:write') && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              aria-label={`Delete ${domain.hostname}`}
                              onClick={() => setDeleting(domain)}
                            >
                              <Trash2 size={14} />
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
      </section>

      {tlsCaps && (
        <section className="panel" aria-labelledby="tls-caps-heading">
          <div className="panel-header">
            <h2 id="tls-caps-heading" className="panel-title">
              TLS challenge capabilities
            </h2>
            <span className="cell-sub">
              HTTPS listener: {tlsCaps.httpsListenerBound ? 'bound' : 'not bound'} · upstream TLS:{' '}
              {tlsCaps.upstreamTlsTerminated ? 'enabled' : 'disabled'}
            </span>
          </div>
          <div className="cap-list" role="table" aria-label="TLS capabilities">
            <div className="cap-row cap-row-head" role="row">
              <span role="columnheader">Challenge</span>
              <span role="columnheader">Status</span>
              <span role="columnheader">Details</span>
            </div>
            {tlsCaps.challenges.map((ch) => (
              <div key={ch.challenge} className="cap-row" role="row">
                <span className="mono cell-primary" role="cell">{ch.challenge}</span>
                <span role="cell">
                  <CapabilityBadge status={ch.status} />
                </span>
                <span className="muted cap-row-detail" role="cell">
                  {ch.details}
                  {ch.adminInstructions ? ` ${ch.adminInstructions}` : ''}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      <CertificateModal
        domain={certDomain}
        onClose={() => setCertDomain(null)}
        onChanged={() => void load()}
      />

      <ConfirmDialog
        open={deleting !== null}
        title="Delete domain"
        message={
          deleting
            ? `Delete '${deleting.hostname}' and any associated certificate? Ingress routes reload immediately.`
            : ''
        }
        confirmLabel="Delete domain"
        danger
        busy={deleteBusy}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleting(null)}
      />
    </>
  );
}
