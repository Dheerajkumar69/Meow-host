import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { ErrorBanner } from '../components/ErrorBanner';
import { Sparkline } from '../components/Sparkline';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatApiErrorMessage } from '../lib/api-error';
import { formatBytes } from '../lib/format';
import type { HostMetricsSnapshot, ResourceLimitsDisclosure } from '../lib/types';

function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export function MetricsPage() {
  const { subscribe } = useWs();
  const [latest, setLatest] = useState<HostMetricsSnapshot | null>(null);
  const [history, setHistory] = useState<HostMetricsSnapshot[]>([]);
  const [limits, setLimits] = useState<ResourceLimitsDisclosure | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await api.getHostMetrics(signal);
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
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    return subscribe('metrics.updated', {}, () => {
      void load();
    });
  }, [subscribe, load]);

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Resource metrics</h1>
          <p className="page-subtitle">
            Host CPU, memory, disk usage, and bounded rolling telemetry from <span className="mono">/proc</span> and <span className="mono">statfs</span>.
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={13} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {limits && <ErrorBanner tone="info" message={limits.note} />}

      {loading ? (
        <p className="muted">Collecting metrics…</p>
      ) : latest ? (
        <div className="form-stack" style={{ gap: 'var(--space-5)' }}>
          <div className="metric-grid">
            <div className="metric-card">
              <span className="metric-label">Host CPU</span>
              <span className="metric-value tabular">
                {latest.cpuPercent !== null ? `${latest.cpuPercent}%` : 'Warming up'}
              </span>
              <Sparkline label="Host CPU percent" values={history.map((h) => h.cpuPercent)} />
              <span className="metric-meta tabular">Load: {latest.loadAverage.join(' / ')}</span>
            </div>

            <div className="metric-card">
              <span className="metric-label">Memory used</span>
              <span className="metric-value tabular">{latest.memoryUsedPercent}%</span>
              <Sparkline
                label="Host memory used percent"
                color="var(--ok)"
                values={history.map((h) => h.memoryUsedPercent)}
              />
              <span className="metric-meta tabular">
                {formatBytes(latest.memoryUsedBytes)} / {formatBytes(latest.memoryTotalBytes)}
              </span>
            </div>

            <div className="metric-card">
              <span className="metric-label">Disk usage</span>
              <span className="metric-value tabular">
                {latest.disk ? `${latest.disk.usedPercent}%` : '—'}
              </span>
              <Sparkline
                label="Disk used percent"
                color="var(--warn)"
                values={history.map((h) => h.disk?.usedPercent ?? null)}
              />
              <span className="metric-meta tabular">
                {latest.disk
                  ? `${formatBytes(latest.disk.usedBytes)} / ${formatBytes(latest.disk.totalBytes)}`
                  : 'Unavailable'}
              </span>
            </div>

            <div className="metric-card">
              <span className="metric-label">System</span>
              <span className="metric-value tabular">{latest.processCount} procs</span>
              <span className="metric-meta tabular">
                Uptime: {fmtMs(latest.uptimeSeconds * 1000)}
              </span>
              <span className="metric-meta tabular">
                Platform RSS: {formatBytes(latest.platformMemoryRssBytes)}
              </span>
            </div>
          </div>

          {limits && (
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">Active user-space safeguards</h2>
              </div>
              <div className="panel-body">
                <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--ink-muted)', display: 'grid', gap: 6 }}>
                  {limits.activeProtections.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            </section>
          )}
        </div>
      ) : null}
    </>
  );
}
