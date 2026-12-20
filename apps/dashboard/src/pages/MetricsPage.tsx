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

function pctToneClass(pct: number): string {
  if (pct >= 90) return ' is-danger';
  if (pct >= 75) return ' is-warn';
  return '';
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
    const interval = window.setInterval(() => {
      void load(controller.signal);
    }, 10_000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [load]);

  useEffect(() => {
    return subscribe('metrics.updated', {}, () => {
      void load();
    });
  }, [subscribe, load]);

  const disks = latest
    ? latest.disks.length > 0
      ? latest.disks
      : latest.disk
        ? [{ ...latest.disk, device: 'host', mountPoint: latest.disk.path, fsType: '' }]
        : []
    : [];

  return (
    <>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">Resource metrics</h1>
          <p className="page-subtitle">
            Host CPU, temperatures, GPUs, memory, swap, network, and all mounted disks from{' '}
            <span className="mono">/proc</span>, <span className="mono">/sys</span>, and{' '}
            <span className="mono">nvidia-smi</span>.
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
              <span className="metric-label">Host CPU ({latest.cpuCores} cores)</span>
              <span className="metric-value tabular">
                {latest.cpuPercent !== null ? `${latest.cpuPercent}%` : 'Warming up'}
              </span>
              <Sparkline label="Host CPU percent" values={history.map((h) => h.cpuPercent)} />
              <span className="metric-meta tabular">
                Load: {latest.loadAverage.join(' / ')}
                {latest.cpuTempCelsius !== null ? ` · Temp: ${latest.cpuTempCelsius.toFixed(1)}°C` : ''}
              </span>
            </div>

            <div className="metric-card">
              <span className="metric-label">Memory &amp; swap</span>
              <span className="metric-value tabular">{latest.memoryUsedPercent}%</span>
              <Sparkline
                label="Host memory used percent"
                color="var(--ok)"
                values={history.map((h) => h.memoryUsedPercent)}
              />
              <span className="metric-meta tabular">
                RAM: {formatBytes(latest.memoryUsedBytes)} / {formatBytes(latest.memoryTotalBytes)}
              </span>
              <span className="metric-meta tabular">
                {latest.swap
                  ? `Swap: ${formatBytes(latest.swap.usedBytes)} / ${formatBytes(latest.swap.totalBytes)} (${latest.swap.usedPercent}%)`
                  : 'Swap: none'}
              </span>
            </div>

            <div className="metric-card">
              <span className="metric-label">Network I/O</span>
              <span className="metric-value tabular">
                {latest.network?.rxBytesPerSec !== null && latest.network?.rxBytesPerSec !== undefined
                  ? `↓ ${formatBytes(latest.network.rxBytesPerSec)}/s`
                  : 'Warming up'}
              </span>
              <Sparkline
                label="Network receive bytes per second"
                color="var(--accent)"
                values={history.map((h) => h.network?.rxBytesPerSec ?? null)}
              />
              <span className="metric-meta tabular">
                {latest.network
                  ? `↑ ${latest.network.txBytesPerSec !== null ? `${formatBytes(latest.network.txBytesPerSec)}/s` : '—'} · Total RX ${formatBytes(latest.network.rxBytes)} / TX ${formatBytes(latest.network.txBytes)}`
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
              <span className="metric-meta tabular">
                GPUs: {latest.gpus.length > 0 ? latest.gpus.length : 'None detected'} · Disks: {disks.length}
              </span>
            </div>
          </div>

          {latest.gpus.length > 0 && (
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">GPUs ({latest.gpus.length})</h2>
              </div>
              <div className="panel-body">
                <div className="metric-grid">
                  {latest.gpus.map((gpu) => (
                    <div key={gpu.index} className="metric-card">
                      <span className="metric-label truncate">
                        GPU {gpu.index} · {gpu.name}
                      </span>
                      <span className="metric-value tabular">
                        {gpu.utilizationPercent !== null ? `${gpu.utilizationPercent}%` : '—'}
                      </span>
                      <div className="vital-track" aria-label={`GPU ${gpu.index} VRAM usage`}>
                        <div
                          className={`vital-fill${pctToneClass(gpu.memoryUsedPercent ?? 0)}`}
                          style={{ width: `${gpu.memoryUsedPercent ?? 0}%` }}
                        />
                      </div>
                      <span className="metric-meta tabular">
                        Temp: {gpu.temperatureCelsius !== null ? `${gpu.temperatureCelsius}°C` : '—'}
                        {gpu.fanSpeedPercent !== null ? ` · Fan: ${gpu.fanSpeedPercent}%` : ''}
                      </span>
                      <span className="metric-meta tabular">
                        VRAM:{' '}
                        {gpu.memoryUsedBytes !== null && gpu.memoryTotalBytes !== null
                          ? `${formatBytes(gpu.memoryUsedBytes)} / ${formatBytes(gpu.memoryTotalBytes)} (${gpu.memoryUsedPercent ?? 0}%)`
                          : '—'}
                      </span>
                      <span className="metric-meta tabular">
                        Power:{' '}
                        {gpu.powerDrawWatts !== null
                          ? `${gpu.powerDrawWatts}W${gpu.powerLimitWatts !== null ? ` / ${gpu.powerLimitWatts}W` : ''}`
                          : '—'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {disks.length > 0 && (
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">Mounted disks ({disks.length})</h2>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Mount</th>
                      <th>Device</th>
                      <th>Type</th>
                      <th>Used</th>
                      <th>Free</th>
                      <th>Total</th>
                      <th style={{ minWidth: 140 }}>Usage</th>
                    </tr>
                  </thead>
                  <tbody>
                    {disks.map((d) => (
                      <tr key={`${d.device}:${d.mountPoint}`}>
                        <td className="mono">{d.mountPoint}</td>
                        <td className="mono muted">{d.device}</td>
                        <td className="muted">{d.fsType || '—'}</td>
                        <td className="tabular">{formatBytes(d.usedBytes)}</td>
                        <td className="tabular">{formatBytes(d.availableBytes)}</td>
                        <td className="tabular">{formatBytes(d.totalBytes)}</td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <div className="vital-track" style={{ flex: 1 }}>
                              <div
                                className={`vital-fill${pctToneClass(d.usedPercent)}`}
                                style={{ width: `${d.usedPercent}%` }}
                              />
                            </div>
                            <span className="mono tabular" style={{ fontSize: 12, width: 42, textAlign: 'right' }}>
                              {d.usedPercent}%
                            </span>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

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
