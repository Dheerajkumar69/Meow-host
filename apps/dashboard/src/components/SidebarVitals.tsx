import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useWs } from '../context/WsContext';
import { api } from '../lib/api';
import { formatBytes, formatUptime } from '../lib/format';
import type { HostMetricsSnapshot } from '../lib/types';

function clampPct(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function toneForPct(value: number | null | undefined): 'ok' | 'warn' | 'danger' {
  const pct = clampPct(value);
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return 'ok';
}

function barToneClass(value: number | null | undefined): string {
  const pct = clampPct(value);
  if (pct >= 90) return ' is-danger';
  if (pct >= 75) return ' is-warn';
  return '';
}

function VitalRow({
  label,
  percent,
  detail,
}: {
  label: string;
  percent: number | null;
  detail?: string;
}) {
  const pct = percent !== null && Number.isFinite(percent) ? clampPct(percent) : null;
  const display = pct !== null ? `${pct.toFixed(pct >= 10 ? 0 : 1)}%` : '—';

  return (
    <div className="vital-row" title={detail}>
      <div className="vital-row-head">
        <span className="vital-label">{label}</span>
        <span className="vital-value">{display}</span>
      </div>
      <div
        className="vital-track"
        role="progressbar"
        aria-label={`${label} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct !== null ? Math.round(pct) : undefined}
      >
        <div
          className={`vital-fill${barToneClass(pct)}`}
          style={{ width: `${pct ?? 0}%` }}
        />
      </div>
    </div>
  );
}

export function SidebarVitals({ onNavigate }: { onNavigate?: () => void }) {
  const { subscribe } = useWs();
  const [latest, setLatest] = useState<HostMetricsSnapshot | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.getHostMetrics(signal);
      setLatest(res.latest);
      setUnavailable(false);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setUnavailable(true);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const interval = window.setInterval(() => {
      void load(controller.signal);
    }, 15_000);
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

  const peakPct = latest
    ? Math.max(
        clampPct(latest.cpuPercent),
        clampPct(latest.memoryUsedPercent),
        clampPct(latest.disk?.usedPercent),
      )
    : 0;
  const healthTone = toneForPct(peakPct);

  return (
    <Link
      to="/metrics"
      className="sidebar-vitals"
      aria-label="Server vitals — open resource metrics"
      onClick={onNavigate}
    >
      <div className="sidebar-vitals-head">
        <span className="sidebar-vitals-title">
          <span
            className={`vitals-dot${latest ? ` is-${healthTone}` : ''}`}
            aria-hidden="true"
          />
          Server vitals
        </span>
        <span className="sidebar-vitals-uptime">
          {latest ? formatUptime(latest.uptimeSeconds) : '…'}
        </span>
      </div>

      {latest ? (
        <>
          <div className="sidebar-vitals-bars">
            <VitalRow
              label="CPU"
              percent={latest.cpuPercent}
              detail={
                latest.cpuPercent !== null
                  ? `CPU ${latest.cpuPercent.toFixed(1)}% · load ${latest.loadAverage[0].toFixed(2)}`
                  : `Load ${latest.loadAverage[0].toFixed(2)}`
              }
            />
            <VitalRow
              label="RAM"
              percent={latest.memoryUsedPercent}
              detail={`${formatBytes(latest.memoryUsedBytes)} / ${formatBytes(latest.memoryTotalBytes)}`}
            />
            {latest.disk && (
              <VitalRow
                label="Disk"
                percent={latest.disk.usedPercent}
                detail={`${formatBytes(latest.disk.usedBytes)} / ${formatBytes(latest.disk.totalBytes)} (${latest.disk.path})`}
              />
            )}
          </div>
          <div className="sidebar-vitals-meta">
            <span>load {latest.loadAverage[0].toFixed(2)}</span>
            <span>{latest.processCount} procs</span>
          </div>
        </>
      ) : (
        <span className="sidebar-vitals-empty">
          {unavailable ? 'Metrics unavailable' : 'Sampling host…'}
        </span>
      )}
    </Link>
  );
}
