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

function toneForTemp(temp: number | null | undefined): 'ok' | 'warn' | 'danger' {
  if (temp === null || temp === undefined || !Number.isFinite(temp)) return 'ok';
  if (temp >= 85) return 'danger';
  if (temp >= 72) return 'warn';
  return 'ok';
}

function barToneClass(tone: 'ok' | 'warn' | 'danger'): string {
  if (tone === 'danger') return ' is-danger';
  if (tone === 'warn') return ' is-warn';
  return '';
}

function shortMountLabel(mountPoint: string): string {
  if (mountPoint === '/') return '/';
  const clean = mountPoint.replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts[parts.length - 1]}`;
}

function formatCompactGb(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 100) return `${gb.toFixed(0)}G`;
  if (gb >= 10) return `${gb.toFixed(1)}G`;
  return `${gb.toFixed(1)}G`;
}

function formatRate(bytesPerSec: number | null): string {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec)) return '—';
  return `${formatBytes(bytesPerSec)}/s`;
}

function VitalRow({
  label,
  percent,
  subRight,
  badge,
  badgeTone,
  detail,
  accentTone,
}: {
  label: string;
  percent: number | null;
  subRight?: string;
  badge?: string;
  badgeTone?: 'ok' | 'warn' | 'danger';
  detail?: string;
  accentTone?: 'ok' | 'warn' | 'danger';
}) {
  const pct = percent !== null && Number.isFinite(percent) ? clampPct(percent) : null;
  const display = pct !== null ? `${pct.toFixed(pct >= 10 ? 0 : 1)}%` : '—';
  const tone = accentTone ?? toneForPct(pct);

  return (
    <div className="vital-row" title={detail}>
      <div className="vital-row-head">
        <span className="vital-label truncate">
          {label}
          {badge && (
            <span className={`vital-temp${badgeTone ? ` is-${badgeTone}` : ''}`}>
              {badge}
            </span>
          )}
        </span>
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
          className={`vital-fill${barToneClass(tone)}`}
          style={{ width: `${pct ?? 0}%` }}
        />
      </div>
      {subRight && <span className="vital-sub">{subRight}</span>}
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
        ? [
            {
              ...latest.disk,
              device: 'host',
              mountPoint: latest.disk.path,
              fsType: '',
            },
          ]
        : []
    : [];

  let healthTone: 'ok' | 'warn' | 'danger' = 'ok';
  if (latest) {
    const tones: Array<'ok' | 'warn' | 'danger'> = [
      toneForPct(latest.cpuPercent),
      toneForPct(latest.memoryUsedPercent),
      toneForTemp(latest.cpuTempCelsius),
      ...disks.map((d) => toneForPct(d.usedPercent)),
      ...latest.gpus.map((g) => toneForTemp(g.temperatureCelsius)),
      ...latest.gpus.map((g) => toneForPct(g.memoryUsedPercent)),
    ];
    if (tones.includes('danger')) healthTone = 'danger';
    else if (tones.includes('warn')) healthTone = 'warn';
  }

  return (
    <Link
      to="/metrics"
      className="sidebar-vitals"
      aria-label="Server vitals — open full resource metrics"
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
              badge={latest.cpuTempCelsius !== null ? `${latest.cpuTempCelsius.toFixed(0)}°C` : undefined}
              badgeTone={toneForTemp(latest.cpuTempCelsius)}
              detail={`CPU ${latest.cpuPercent !== null ? `${latest.cpuPercent.toFixed(1)}%` : 'warming up'} · ${latest.cpuCores} cores · load ${latest.loadAverage.join(' / ')}${latest.cpuTempCelsius !== null ? ` · ${latest.cpuTempCelsius.toFixed(1)}°C` : ''}`}
            />
            <VitalRow
              label="RAM"
              percent={latest.memoryUsedPercent}
              detail={`${formatBytes(latest.memoryUsedBytes)} / ${formatBytes(latest.memoryTotalBytes)}`}
            />
            {latest.swap && (
              <VitalRow
                label="Swap"
                percent={latest.swap.usedPercent}
                detail={`${formatBytes(latest.swap.usedBytes)} / ${formatBytes(latest.swap.totalBytes)}`}
              />
            )}
          </div>

          {latest.gpus.length > 0 && (
            <div className="sidebar-vitals-group">
              <span className="sidebar-vitals-sublabel">GPU</span>
              <div className="sidebar-vitals-scroll">
                {latest.gpus.map((gpu) => {
                  const vramPart =
                    gpu.memoryUsedBytes !== null && gpu.memoryTotalBytes !== null
                      ? `${formatCompactGb(gpu.memoryUsedBytes)}/${formatCompactGb(gpu.memoryTotalBytes)}`
                      : null;
                  const pwrPart = gpu.powerDrawWatts !== null ? `${gpu.powerDrawWatts.toFixed(0)}W` : null;
                  const sub = [vramPart, pwrPart].filter(Boolean).join(' · ') || undefined;
                  return (
                    <VitalRow
                      key={gpu.index}
                      label={`GPU ${gpu.index}`}
                      percent={gpu.utilizationPercent}
                      badge={gpu.temperatureCelsius !== null ? `${gpu.temperatureCelsius.toFixed(0)}°C` : undefined}
                      badgeTone={toneForTemp(gpu.temperatureCelsius)}
                      subRight={sub}
                      detail={`${gpu.name}${gpu.utilizationPercent !== null ? ` · util ${gpu.utilizationPercent}%` : ''}${gpu.temperatureCelsius !== null ? ` · ${gpu.temperatureCelsius}°C` : ''}${vramPart ? ` · VRAM ${vramPart}` : ''}${pwrPart ? ` · ${pwrPart}${gpu.powerLimitWatts !== null ? `/${gpu.powerLimitWatts.toFixed(0)}W` : ''}` : ''}`}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {disks.length > 0 && (
            <div className="sidebar-vitals-group">
              <span className="sidebar-vitals-sublabel">Disks ({disks.length})</span>
              <div className="sidebar-vitals-scroll">
                {disks.map((d) => (
                  <VitalRow
                    key={`${d.device}:${d.mountPoint}`}
                    label={shortMountLabel(d.mountPoint)}
                    percent={d.usedPercent}
                    detail={`${d.mountPoint} (${d.device}${d.fsType ? `, ${d.fsType}` : ''}) — ${formatBytes(d.usedBytes)} / ${formatBytes(d.totalBytes)} (${formatBytes(d.availableBytes)} free)`}
                  />
                ))}
              </div>
            </div>
          )}

          {latest.network && (
            <div
              className="sidebar-vitals-net"
              title={`Total RX ${formatBytes(latest.network.rxBytes)} · TX ${formatBytes(latest.network.txBytes)} (${latest.network.interfaces.map((i) => i.name).join(', ') || 'none'})`}
            >
              <span>↓ {formatRate(latest.network.rxBytesPerSec)}</span>
              <span>↑ {formatRate(latest.network.txBytesPerSec)}</span>
            </div>
          )}

          <div className="sidebar-vitals-meta">
            <span>load {latest.loadAverage[0].toFixed(2)}</span>
            <span>{latest.cpuCores}c · {latest.processCount}p</span>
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
