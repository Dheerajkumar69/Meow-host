import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatBytes } from '../lib/format';
import type { AppMetricsSnapshot, ResourceLimitsDisclosure } from '../lib/types';
import { ErrorBanner } from './ErrorBanner';
import { Sparkline } from './Sparkline';

function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function AppMetricsPanel({ appId }: { appId: string }) {
  const { subscribe } = useWs();
  const [latest, setLatest] = useState<AppMetricsSnapshot | null>(null);
  const [history, setHistory] = useState<AppMetricsSnapshot[]>([]);
  const [limits, setLimits] = useState<ResourceLimitsDisclosure | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.getAppMetrics(appId, signal);
      setLatest(res.latest);
      setHistory(res.history);
      setLimits(res.limits);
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

  useEffect(() => {
    return subscribe('metrics.updated', { appId }, () => {
      void load();
    });
  }, [subscribe, appId, load]);

  return (
    <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {limits && (
        <ErrorBanner tone="info" message={limits.note} />
      )}

      <section className="panel" aria-labelledby="app-metrics-heading">
        <div className="panel-header">
          <h2 id="app-metrics-heading" className="panel-title">
            Process metrics
          </h2>
          <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} aria-hidden="true" />
            Refresh
          </button>
        </div>
        <div className="panel-body">
          {loading ? (
            <p className="muted">Reading /proc metrics…</p>
          ) : (
            <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
              <div className="metric-grid">
                <div className="metric-card">
                  <span className="metric-label">CPU usage</span>
                  <span className="metric-value tabular">
                    {latest?.cpuPercent !== null && latest?.cpuPercent !== undefined
                      ? `${latest.cpuPercent}%`
                      : '—'}
                  </span>
                  <Sparkline
                    label="Application CPU percent"
                    values={history.map((h) => h.cpuPercent)}
                  />
                </div>
                <div className="metric-card">
                  <span className="metric-label">Memory (RSS)</span>
                  <span className="metric-value tabular">
                    {latest?.memoryRssBytes !== null && latest?.memoryRssBytes !== undefined
                      ? formatBytes(latest.memoryRssBytes)
                      : '—'}
                  </span>
                  <Sparkline
                    label="Application RSS bytes"
                    color="var(--ok)"
                    values={history.map((h) => h.memoryRssBytes)}
                  />
                </div>
                <div className="metric-card">
                  <span className="metric-label">Uptime</span>
                  <span className="metric-value tabular">
                    {latest?.uptimeSeconds !== null && latest?.uptimeSeconds !== undefined
                      ? fmtMs(latest.uptimeSeconds * 1000)
                      : '—'}
                  </span>
                  <span className="metric-meta">
                    PID: {latest?.pid ?? 'not running'} · Restarts: {latest?.restartCount ?? 0}
                  </span>
                </div>
                <div className="metric-card">
                  <span className="metric-label">Log volume</span>
                  <span className="metric-value tabular">
                    {formatBytes(latest?.logBytes ?? 0)}
                  </span>
                  <span className="metric-meta">
                    Last deploy:{' '}
                    {latest?.lastDeployDurationMs !== null && latest?.lastDeployDurationMs !== undefined
                      ? fmtMs(latest.lastDeployDurationMs)
                      : '—'}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
