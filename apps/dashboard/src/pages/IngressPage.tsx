import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import { CopyButton } from '../components/CopyButton';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { CapabilityBadge, StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { ApiError, formatApiErrorMessage } from '../lib/api-error';
import { formatBytes, formatRelativeTime } from '../lib/format';
import type {
  ExternalProxyConfigResponse,
  ExternalProxyReport,
  IngressRoute,
  IngressStatus,
} from '../lib/types';

export function IngressPage() {
  const { can } = useAuth();
  const { subscribe } = useWs();
  const { notify } = useToast();

  const [status, setStatus] = useState<IngressStatus | null>(null);
  const [ingressNote, setIngressNote] = useState<string | null>(null);
  const [routes, setRoutes] = useState<IngressRoute[]>([]);
  const [proxies, setProxies] = useState<ExternalProxyReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  // Snippet generator
  const [provider, setProvider] = useState<'caddy' | 'nginx' | 'traefik'>('caddy');
  const [hostname, setHostname] = useState('app.example.com');
  const [enableHttps, setEnableHttps] = useState(true);
  const [tlsEmail, setTlsEmail] = useState('');
  const [snippet, setSnippet] = useState<ExternalProxyConfigResponse | null>(null);
  const [snippetError, setSnippetError] = useState<string | null>(null);
  const [snippetBusy, setSnippetBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    setIngressNote(null);
    try {
      const [proxyResult, statusResult] = await Promise.allSettled([
        api.getExternalProxies(signal),
        Promise.all([
          api.getIngressStatus(signal),
          can('domains:read') ? api.listIngressRoutes(signal) : Promise.resolve({ items: [] }),
        ]),
      ]);

      if (proxyResult.status === 'fulfilled') {
        setProxies(proxyResult.value);
      } else if (!(proxyResult.reason instanceof DOMException && proxyResult.reason.name === 'AbortError')) {
        setError(formatApiErrorMessage(proxyResult.reason));
      }

      if (statusResult.status === 'fulfilled') {
        setStatus(statusResult.value[0]);
        setRoutes(statusResult.value[1].items);
      } else {
        const err = statusResult.reason;
        if (err instanceof ApiError && err.status === 501) {
          setStatus(null);
          setRoutes([]);
          setIngressNote(err.message);
        } else if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setError((prev) => prev ?? formatApiErrorMessage(err));
        }
      }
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
    const unsub = subscribe('ingress.reloaded', {}, () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void load();
      }, 250);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unsub();
    };
  }, [subscribe, load]);

  const handleReload = async () => {
    setReloading(true);
    try {
      const res = await api.reloadIngress();
      setStatus(res.status);
      notify(`Reloaded ingress (${res.status.routeCount} route(s)).`, 'ok');
    } catch (err) {
      notify(formatApiErrorMessage(err), 'error');
    } finally {
      setReloading(false);
    }
  };

  const handleGenerate = async (event: FormEvent) => {
    event.preventDefault();
    setSnippetError(null);
    setSnippetBusy(true);
    try {
      const res = await api.renderExternalProxyConfig({
        provider,
        hostname: hostname.trim(),
        enableHttps,
        ...(tlsEmail.trim() ? { tlsEmail: tlsEmail.trim() } : {}),
      });
      setSnippet(res);
    } catch (err) {
      setSnippetError(formatApiErrorMessage(err));
    } finally {
      setSnippetBusy(false);
    }
  };

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Ingress</h1>
          <p className="page-subtitle">
            User-space HTTP/WebSocket reverse proxy routes and upstream proxy guidance.
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {can('settings:write') && status && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={reloading}
              onClick={() => void handleReload()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {reloading ? 'Reloading…' : 'Reload ingress'}
            </button>
          )}
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {ingressNote && <ErrorBanner tone="warn" message={ingressNote} />}

      {status && (
        <div className="metrics-strip" role="region" aria-label="Ingress status">
          <div className="metric-cell">
            <span className="metric-label">HTTP listener</span>
            <span className="metric-value mono" style={{ fontSize: 15 }}>
              {status.httpAddress ? `${status.httpAddress.host}:${status.httpAddress.port}` : 'Unbound'}
            </span>
            <span className="metric-meta">{status.mode}</span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Routes loaded</span>
            <span className="metric-value tabular">{status.routeCount}</span>
            <span className="metric-meta tabular">
              {status.proxyRouteCount} proxy · {status.staticRouteCount} static
            </span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Requests / errors</span>
            <span className="metric-value tabular">
              {status.requestCount} / {status.errorCount}
            </span>
            <span className="metric-meta tabular">
              {status.activeConnections} HTTP · {status.activeWebSockets} WS active
            </span>
          </div>
          <div className="metric-cell">
            <span className="metric-label">Traffic</span>
            <span className="metric-value tabular" style={{ fontSize: 15 }}>
              {formatBytes(status.bytesIn)} in
            </span>
            <span className="metric-meta tabular">
              {formatBytes(status.bytesOut)} out · reloaded {formatRelativeTime(status.lastReloadAt)}
            </span>
          </div>
        </div>
      )}

      <section className="panel" aria-labelledby="routes-heading">
        <div className="panel-header">
          <h2 id="routes-heading" className="panel-title">
            Active routes
          </h2>
          <span className="cell-sub tabular">{routes.length} routes</span>
        </div>
        {routes.length === 0 ? (
          <EmptyState
            title="No active ingress routes"
            text="Attach a domain to an application with a deployed release, then reload ingress."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Hostname</th>
                  <th>Kind</th>
                  <th>Upstream / root</th>
                </tr>
              </thead>
              <tbody>
                {routes.map((route) => (
                  <tr key={route.id}>
                    <td>
                      <span className="mono cell-primary">{route.hostname}</span>
                      {route.isWildcard && <span className="badge badge-neutral" style={{ marginLeft: 8 }}>wildcard</span>}
                    </td>
                    <td>
                      <StatusBadge tone={route.kind === 'proxy' ? 'accent' : 'ok'} label={route.kind} />
                    </td>
                    <td className="mono muted">
                      {route.kind === 'proxy'
                        ? route.targets?.map((t) => `${t.host}:${t.port}`).join(', ') || '—'
                        : route.staticConfig?.rootDir || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {proxies && (
        <section className="panel" aria-labelledby="ext-proxies-heading">
          <div className="panel-header">
            <h2 id="ext-proxies-heading" className="panel-title">
              Host reverse proxies
            </h2>
            <span className="cell-sub">Privileged ports 80/443 unavailable without admin permissions</span>
          </div>
          <div className="cap-list" role="table" aria-label="Detected host reverse proxies">
            <div className="cap-row cap-row-head" role="row">
              <span role="columnheader">Proxy</span>
              <span role="columnheader">Status</span>
              <span role="columnheader">Details</span>
            </div>
            {proxies.adapters.map((adapter) => (
              <div key={adapter.provider} className="cap-row" role="row">
                <span className="cell-primary" role="cell">
                  {adapter.provider}
                  {adapter.binaryPath && <div className="cell-sub mono">{adapter.binaryPath}</div>}
                </span>
                <span role="cell">
                  <CapabilityBadge status={adapter.status} />
                </span>
                <span className="muted cap-row-detail" role="cell">
                  {adapter.details}
                  {adapter.adminInstructions ? ` ${adapter.adminInstructions}` : ''}
                </span>
              </div>
            ))}
          </div>
          <div className="panel-body-tight" style={{ borderTop: '1px solid var(--border)' }}>
            <p className="cell-sub">{proxies.recommendedAction}</p>
          </div>
        </section>
      )}

      <section className="panel" aria-labelledby="config-gen-heading">
        <div className="panel-header">
          <h2 id="config-gen-heading" className="panel-title">
            Upstream reverse proxy config snippet
          </h2>
        </div>
        <div className="panel-body form-stack">
          {snippetError && <ErrorBanner message={snippetError} />}
          <form className="form-grid" onSubmit={(e) => void handleGenerate(e)}>
            <div className="field">
              <label htmlFor="proxy-provider" className="field-label">
                Proxy
              </label>
              <select
                id="proxy-provider"
                className="select"
                value={provider}
                onChange={(e) => setProvider(e.target.value as 'caddy' | 'nginx' | 'traefik')}
              >
                <option value="caddy">Caddy</option>
                <option value="nginx">Nginx</option>
                <option value="traefik">Traefik</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="proxy-host" className="field-label">
                Public hostname
              </label>
              <input
                id="proxy-host"
                className="input mono"
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="proxy-email" className="field-label">
                TLS email (optional)
              </label>
              <input
                id="proxy-email"
                type="email"
                className="input"
                value={tlsEmail}
                onChange={(e) => setTlsEmail(e.target.value)}
                placeholder="ops@example.com"
              />
            </div>
            <div className="field" style={{ justifyContent: 'flex-end', paddingBottom: 8 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={enableHttps}
                  onChange={(e) => setEnableHttps(e.target.checked)}
                />
                <span>Enable HTTPS block</span>
              </label>
            </div>
            <div className="field-full">
              <button type="submit" className="btn btn-primary btn-sm" disabled={snippetBusy}>
                {snippetBusy ? 'Generating…' : 'Render snippet'}
              </button>
            </div>
          </form>

          {snippet && (
            <div className="code-block-wrap">
              <div className="code-block-bar">
                <span>
                  {snippet.provider} → {snippet.upstream}
                </span>
                <CopyButton value={snippet.config} label="Copy config" />
              </div>
              <pre className="code-block">{snippet.config}</pre>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
