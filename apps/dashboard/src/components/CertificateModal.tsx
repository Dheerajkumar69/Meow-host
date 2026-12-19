import { useEffect, useState, type FormEvent } from 'react';
import { CopyButton } from './CopyButton';
import { ErrorBanner } from './ErrorBanner';
import { Modal } from './Modal';
import { StatusBadge } from './StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatTimestamp } from '../lib/format';
import type { CertificateRecord, DomainRecord, PendingAcmeChallenge } from '../lib/types';

export function CertificateModal({
  domain,
  onClose,
  onChanged,
}: {
  domain: DomainRecord | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { can } = useAuth();
  const { notify } = useToast();

  const [cert, setCert] = useState<CertificateRecord | null>(null);
  const [pending, setPending] = useState<PendingAcmeChallenge | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [provider, setProvider] = useState<'upstream' | 'manual' | 'acme_dns01'>('upstream');
  const [issuer, setIssuer] = useState('');
  const [certPem, setCertPem] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [acmeEmail, setAcmeEmail] = useState('');
  const [dnsProviderType, setDnsProviderType] = useState<'manual' | 'cloudflare' | 'webhook'>('manual');
  const [cfToken, setCfToken] = useState('');
  const [cfZoneId, setCfZoneId] = useState('');
  const [hookCreateUrl, setHookCreateUrl] = useState('');
  const [hookDeleteUrl, setHookDeleteUrl] = useState('');
  const [hookToken, setHookToken] = useState('');

  useEffect(() => {
    if (!domain) return;
    setError(null);
    setCertPem('');
    setKeyPem('');
    setCfToken('');
    setHookToken('');
    setLoading(true);
    const controller = new AbortController();
    api
      .getDomainCertificate(domain.id, controller.signal)
      .then((res) => {
        setCert(res.certificate);
        setPending(res.pendingChallenge);
        if (res.certificate) {
          setProvider(res.certificate.provider);
          setIssuer(res.certificate.issuer ?? '');
        }
      })
      .catch((err) => {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setError(formatApiErrorMessage(err));
        }
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [domain]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!domain) return;
    setError(null);
    setBusy(true);
    try {
      let body: Parameters<typeof api.configureDomainCertificate>[1];
      if (provider === 'upstream') {
        body = { provider: 'upstream', ...(issuer.trim() ? { issuer: issuer.trim() } : {}) };
      } else if (provider === 'manual') {
        body = { provider: 'manual', certPem: certPem.trim(), keyPem: keyPem.trim() };
      } else {
        const dnsProvider =
          dnsProviderType === 'cloudflare'
            ? { providerType: 'cloudflare' as const, apiToken: cfToken.trim(), zoneId: cfZoneId.trim() }
            : dnsProviderType === 'webhook'
              ? {
                  providerType: 'webhook' as const,
                  createUrl: hookCreateUrl.trim(),
                  deleteUrl: hookDeleteUrl.trim(),
                  ...(hookToken.trim() ? { authToken: hookToken.trim() } : {}),
                }
              : { providerType: 'manual' as const };
        body = {
          provider: 'acme_dns01',
          email: acmeEmail.trim(),
          dnsProvider,
        };
      }

      const res = await api.configureDomainCertificate(domain.id, body);
      setCert(res.certificate);
      setPending(res.pendingChallenge ?? null);
      setCertPem('');
      setKeyPem('');
      setCfToken('');
      setHookToken('');

      if (res.mode === 'pending_manual_dns') {
        notify('ACME DNS-01 challenge created. Add the TXT record below and click Finalize.', 'info');
      } else if (res.mode === 'upstream') {
        notify('Upstream TLS metadata saved.', 'ok');
      } else {
        notify(`Certificate installed for ${domain.hostname}.`, 'ok');
      }
      onChanged();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFinalize = async () => {
    if (!domain) return;
    setError(null);
    setBusy(true);
    try {
      const res = await api.finalizeDomainCertificate(domain.id);
      setCert(res.certificate);
      setPending(null);
      notify(`Certificate finalized for ${domain.hostname}.`, 'ok');
      onChanged();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRenew = async () => {
    if (!domain) return;
    setError(null);
    setBusy(true);
    try {
      const res = await api.renewDomainCertificate(domain.id);
      setCert(res.certificate);
      notify(`Renewed certificate for ${domain.hostname}.`, 'ok');
      onChanged();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!domain) return;
    setError(null);
    setBusy(true);
    try {
      await api.deleteDomainCertificate(domain.id);
      setCert(null);
      setPending(null);
      notify(`Removed certificate for ${domain.hostname}.`, 'ok');
      onChanged();
    } catch (err) {
      setError(formatApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={domain !== null}
      title={domain ? `TLS certificate — ${domain.hostname}` : 'TLS certificate'}
      onClose={busy ? () => {} : onClose}
      footer={
        <div className="toolbar" style={{ width: '100%' }}>
          <div className="toolbar-group">
            {cert && can('domains:write') && (
              <>
                {cert.provider === 'acme_dns01' && (
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleRenew()}>
                    Renew now
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  disabled={busy}
                  onClick={() => void handleDelete()}
                >
                  Remove cert
                </button>
              </>
            )}
          </div>
          <div className="toolbar-group">
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              Close
            </button>
            {can('domains:write') && (
              <button type="submit" form="cert-form" className="btn btn-primary" disabled={busy || loading}>
                {busy ? 'Working…' : 'Save TLS configuration'}
              </button>
            )}
          </div>
        </div>
      }
    >
      <div className="form-stack">
        {error && <ErrorBanner message={error} />}

        {loading ? (
          <div className="skeleton" style={{ width: '60%' }} />
        ) : (
          <>
            {cert && (
              <div className="kv-list" style={{ paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
                <div className="kv-item">
                  <span className="kv-label">Status</span>
                  <span className="kv-value">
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
                      label={cert.status}
                    />
                  </span>
                </div>
                <div className="kv-item">
                  <span className="kv-label">Provider</span>
                  <span className="kv-value mono">{cert.provider}</span>
                </div>
                <div className="kv-item">
                  <span className="kv-label">Issuer</span>
                  <span className="kv-value">{cert.issuer ?? '—'}</span>
                </div>
                <div className="kv-item">
                  <span className="kv-label">Expires</span>
                  <span className="kv-value tabular">{formatTimestamp(cert.expiresAt)}</span>
                </div>
                {cert.lastError && (
                  <div className="kv-item" style={{ gridColumn: '1 / -1' }}>
                    <ErrorBanner message={cert.lastError} />
                  </div>
                )}
              </div>
            )}

            {pending && (
              <div className="banner banner-info" style={{ flexDirection: 'column', gap: 10 }}>
                <span>Add this DNS TXT record for ACME DNS-01 verification, then finalize:</span>
                <div className="inline-code-row">
                  <span className="cell-sub">Name:</span>
                  <span className="inline-code-pill">{pending.txtRecordName}</span>
                  <CopyButton value={pending.txtRecordName} label="Copy" />
                </div>
                <div className="inline-code-row">
                  <span className="cell-sub">Value:</span>
                  <span className="inline-code-pill">{pending.txtRecordValue}</span>
                  <CopyButton value={pending.txtRecordValue} label="Copy" />
                </div>
                {can('domains:write') && (
                  <div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={() => void handleFinalize()}
                    >
                      Finalize challenge
                    </button>
                  </div>
                )}
              </div>
            )}

            {can('domains:write') && (
              <form id="cert-form" className="form-stack" onSubmit={(e) => void handleSubmit(e)}>
                <div className="field">
                  <label htmlFor="cert-provider" className="field-label">
                    TLS mode
                  </label>
                  <select
                    id="cert-provider"
                    className="select"
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as 'upstream' | 'manual' | 'acme_dns01')}
                  >
                    <option value="upstream">Upstream proxy TLS (Caddy / Nginx / Cloudflare)</option>
                    <option value="manual">Manual PEM certificate bundle</option>
                    <option value="acme_dns01">ACME DNS-01 (Let's Encrypt compatible)</option>
                  </select>
                </div>

                {provider === 'upstream' && (
                  <div className="field">
                    <label htmlFor="cert-issuer" className="field-label">
                      Upstream issuer note (optional)
                    </label>
                    <input
                      id="cert-issuer"
                      className="input"
                      value={issuer}
                      onChange={(e) => setIssuer(e.target.value)}
                      placeholder="External reverse proxy"
                    />
                  </div>
                )}

                {provider === 'manual' && (
                  <>
                    <div className="field">
                      <label htmlFor="cert-pem" className="field-label">
                        Fullchain certificate PEM
                      </label>
                      <textarea
                        id="cert-pem"
                        className="textarea mono"
                        style={{ minHeight: 110 }}
                        value={certPem}
                        onChange={(e) => setCertPem(e.target.value)}
                        placeholder="-----BEGIN CERTIFICATE-----"
                        required
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="cert-key-pem" className="field-label">
                        Private key PEM (stored at 0600)
                      </label>
                      <textarea
                        id="cert-key-pem"
                        className="textarea mono"
                        style={{ minHeight: 110 }}
                        value={keyPem}
                        onChange={(e) => setKeyPem(e.target.value)}
                        placeholder="-----BEGIN PRIVATE KEY-----"
                        required
                      />
                    </div>
                  </>
                )}

                {provider === 'acme_dns01' && (
                  <>
                    <div className="field">
                      <label htmlFor="acme-email" className="field-label">
                        ACME account email
                      </label>
                      <input
                        id="acme-email"
                        type="email"
                        className="input"
                        value={acmeEmail}
                        onChange={(e) => setAcmeEmail(e.target.value)}
                        placeholder="ops@example.com"
                        required
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="dns-provider" className="field-label">
                        DNS-01 challenge provider
                      </label>
                      <select
                        id="dns-provider"
                        className="select"
                        value={dnsProviderType}
                        onChange={(e) =>
                          setDnsProviderType(e.target.value as 'manual' | 'cloudflare' | 'webhook')
                        }
                      >
                        <option value="manual">Manual two-step TXT record</option>
                        <option value="cloudflare">Cloudflare API token (encrypted at rest)</option>
                        <option value="webhook">Custom DNS webhook (SSRF-validated)</option>
                      </select>
                    </div>
                    {dnsProviderType === 'cloudflare' && (
                      <div className="form-grid">
                        <div className="field">
                          <label htmlFor="cf-zone" className="field-label">
                            Zone ID
                          </label>
                          <input
                            id="cf-zone"
                            className="input mono"
                            value={cfZoneId}
                            onChange={(e) => setCfZoneId(e.target.value)}
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="cf-token" className="field-label">
                            API token
                          </label>
                          <input
                            id="cf-token"
                            type="password"
                            className="input mono"
                            value={cfToken}
                            onChange={(e) => setCfToken(e.target.value)}
                            autoComplete="off"
                            required
                          />
                        </div>
                      </div>
                    )}
                    {dnsProviderType === 'webhook' && (
                      <>
                        <div className="field">
                          <label htmlFor="hook-create" className="field-label">
                            Create TXT webhook URL
                          </label>
                          <input
                            id="hook-create"
                            type="url"
                            className="input mono"
                            value={hookCreateUrl}
                            onChange={(e) => setHookCreateUrl(e.target.value)}
                            placeholder="https://dns.example.com/txt/create"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="hook-delete" className="field-label">
                            Delete TXT webhook URL
                          </label>
                          <input
                            id="hook-delete"
                            type="url"
                            className="input mono"
                            value={hookDeleteUrl}
                            onChange={(e) => setHookDeleteUrl(e.target.value)}
                            placeholder="https://dns.example.com/txt/delete"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="hook-token" className="field-label">
                            Bearer auth token (optional)
                          </label>
                          <input
                            id="hook-token"
                            type="password"
                            className="input mono"
                            value={hookToken}
                            onChange={(e) => setHookToken(e.target.value)}
                            autoComplete="off"
                          />
                        </div>
                      </>
                    )}
                  </>
                )}
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
