import os from 'node:os';
import type { DatabaseContext } from '@meowdeploy/database';
import type { Logger } from '@meowdeploy/logging';
import {
  getAppPaths,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';
import {
  computeCpuPercent,
  countUserProcesses,
  measureDirectorySize,
  readAllDiskUsages,
  readCpuTemperatureCelsius,
  readDiskUsage,
  readHostCpuTotals,
  readHostMemoryInfo,
  readHostSwapInfo,
  readNetworkTotals,
  readNvidiaGpuMetrics,
  readProcessMetrics,
  type DiskUsageInfo,
  type GpuMetricsInfo,
  type HostCpuTotals,
  type HostSwapInfo,
  type MountDiskUsageInfo,
  type NetworkMetricsInfo,
  type NetworkTotals,
} from './proc-metrics.js';

export interface HostMetricsSnapshot {
  timestamp: string;
  cpuPercent: number | null;
  cpuCores: number;
  cpuTempCelsius: number | null;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryAvailableBytes: number;
  memoryUsedPercent: number;
  swap: HostSwapInfo | null;
  loadAverage: [number, number, number];
  uptimeSeconds: number;
  processCount: number;
  disk: DiskUsageInfo | null;
  disks: MountDiskUsageInfo[];
  network: NetworkMetricsInfo | null;
  gpus: GpuMetricsInfo[];
  platformMemoryRssBytes: number;
}

export interface AppMetricsSnapshot {
  applicationId: string;
  timestamp: string;
  pid: number | null;
  status: string;
  healthy: string | null;
  cpuPercent: number | null;
  memoryRssBytes: number | null;
  threads: number | null;
  uptimeSeconds: number | null;
  restartCount: number;
  logBytes: number;
  lastDeployDurationMs: number | null;
}

export interface ResourceLimitsDisclosure {
  hardLimitsAvailable: false;
  cgroupEnforcement: 'UNSUPPORTED';
  note: string;
  activeProtections: string[];
}

export interface MetricsCollectorOptions {
  homeDir: string;
  dbContext: DatabaseContext;
  eventBus: TypedEventBus<PlatformEventMap>;
  logger: Logger;
  sampleIntervalMs?: number;
  historySize?: number;
  diskAlertThresholdPercent?: number;
  onDiskThreshold?: (info: { usedPercent: number; threshold: number; disk: DiskUsageInfo }) => void | Promise<void>;
  now?: () => Date;
}

export const RESOURCE_LIMITS_DISCLOSURE: ResourceLimitsDisclosure = {
  hardLimitsAvailable: false,
  cgroupEnforcement: 'UNSUPPORTED',
  note: 'Hard per-application CPU and memory limits require delegated cgroups or administrator provisioning. Unprivileged user-space monitoring is advisory only.',
  activeProtections: [
    'Bounded build concurrency',
    'Process & build timeouts',
    'Bounded log buffers & file caps',
    'Bounded metrics ring buffers',
    'Disk usage threshold alerts',
  ],
};

function pushBounded<T>(arr: T[], item: T, maxLen: number): void {
  arr.push(item);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

export class MetricsCollector {
  private readonly homeDir: string;
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap>;
  private readonly logger: Logger;
  private readonly sampleIntervalMs: number;
  private readonly historySize: number;
  private readonly diskAlertThresholdPercent: number;
  private readonly onDiskThreshold:
    | ((info: { usedPercent: number; threshold: number; disk: DiskUsageInfo }) => void | Promise<void>)
    | undefined;
  private readonly now: () => Date;

  private timer: NodeJS.Timeout | null = null;
  private prevHostCpu: HostCpuTotals | null = null;
  private prevNetwork: { sample: NetworkTotals; atMs: number } | null = null;
  private latestGpus: GpuMetricsInfo[] = [];
  private gpuRefreshInFlight = false;
  private gpuProbeAvailable = true;
  private readonly prevAppCpu = new Map<string, { ticks: number; hostTotal: number; startTime: string }>();
  private readonly hostHistory: HostMetricsSnapshot[] = [];
  private readonly appHistory = new Map<string, AppMetricsSnapshot[]>();

  constructor(options: MetricsCollectorOptions) {
    this.homeDir = options.homeDir;
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.logger = options.logger.child('metrics');
    this.sampleIntervalMs = Math.max(2_000, options.sampleIntervalMs ?? 15_000);
    this.historySize = Math.max(10, options.historySize ?? 120);
    this.diskAlertThresholdPercent = Math.min(99, Math.max(50, options.diskAlertThresholdPercent ?? 85));
    this.onDiskThreshold = options.onDiskThreshold;
    this.now = options.now ?? (() => new Date());
  }

  public start(): void {
    if (this.timer) return;
    void this.refreshGpus();
    this.collect();
    this.timer = setInterval(() => {
      void this.refreshGpus();
      this.collect();
    }, this.sampleIntervalMs);
    this.timer.unref();
  }

  private async refreshGpus(): Promise<void> {
    if (!this.gpuProbeAvailable || this.gpuRefreshInFlight) return;
    this.gpuRefreshInFlight = true;
    try {
      const result = await readNvidiaGpuMetrics();
      this.gpuProbeAvailable = result.available;
      this.latestGpus = result.gpus;
      // Mirror fresh GPU telemetry onto the latest host snapshot immediately when available.
      const last = this.hostHistory[this.hostHistory.length - 1];
      if (last && result.gpus.length > 0) {
        last.gpus = result.gpus;
      }
    } catch {
      // Ignore unexpected probe errors.
    } finally {
      this.gpuRefreshInFlight = false;
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public collect(): { host: HostMetricsSnapshot; apps: AppMetricsSnapshot[] } {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const timestamp = nowDate.toISOString();
    const curCpu = readHostCpuTotals();
    const cpuPercent = computeCpuPercent(this.prevHostCpu, curCpu);
    const hostTotalDelta =
      this.prevHostCpu && curCpu ? Math.max(0, curCpu.total - this.prevHostCpu.total) : 0;
    this.prevHostCpu = curCpu;

    const mem = readHostMemoryInfo();
    const swap = readHostSwapInfo();
    const cpuTempCelsius = readCpuTemperatureCelsius();
    const disk = readDiskUsage(this.homeDir);
    const disks = readAllDiskUsages({ fallbackPath: this.homeDir });
    const netSample = readNetworkTotals();
    let network: NetworkMetricsInfo | null = null;
    if (netSample) {
      let rxBytesPerSec: number | null = null;
      let txBytesPerSec: number | null = null;
      if (this.prevNetwork) {
        const elapsedSec = (nowMs - this.prevNetwork.atMs) / 1000;
        if (elapsedSec > 0) {
          const rxDelta = netSample.rxBytes - this.prevNetwork.sample.rxBytes;
          const txDelta = netSample.txBytes - this.prevNetwork.sample.txBytes;
          if (rxDelta >= 0) rxBytesPerSec = Math.round(rxDelta / elapsedSec);
          if (txDelta >= 0) txBytesPerSec = Math.round(txDelta / elapsedSec);
        }
      }
      this.prevNetwork = { sample: netSample, atMs: nowMs };
      network = {
        rxBytes: netSample.rxBytes,
        txBytes: netSample.txBytes,
        rxBytesPerSec,
        txBytesPerSec,
        interfaces: netSample.interfaces,
      };
    }

    const loadRaw = os.loadavg();
    const host: HostMetricsSnapshot = {
      timestamp,
      cpuPercent,
      cpuCores: Math.max(1, os.cpus().length),
      cpuTempCelsius,
      memoryTotalBytes: mem.totalBytes,
      memoryUsedBytes: mem.usedBytes,
      memoryAvailableBytes: mem.availableBytes,
      memoryUsedPercent: mem.usedPercent,
      swap,
      loadAverage: [
        Math.round((loadRaw[0] ?? 0) * 100) / 100,
        Math.round((loadRaw[1] ?? 0) * 100) / 100,
        Math.round((loadRaw[2] ?? 0) * 100) / 100,
      ],
      uptimeSeconds: Math.floor(os.uptime()),
      processCount: countUserProcesses(),
      disk,
      disks,
      network,
      gpus: this.latestGpus,
      platformMemoryRssBytes: process.memoryUsage().rss,
    };
    pushBounded(this.hostHistory, host, this.historySize);

    this.eventBus.emit('metrics.updated', {
      scope: 'host',
      applicationId: null,
      cpuPercent: host.cpuPercent,
      memoryRssBytes: host.memoryUsedBytes,
      diskUsedPercent: host.disk?.usedPercent ?? null,
      timestamp,
    });

    if (disk && disk.usedPercent >= this.diskAlertThresholdPercent && this.onDiskThreshold) {
      try {
        const res = this.onDiskThreshold({
          usedPercent: disk.usedPercent,
          threshold: this.diskAlertThresholdPercent,
          disk,
        });
        if (res instanceof Promise) {
          res.catch((err) => {
            this.logger.warn('metrics.disk_alert_failed', {
              message: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } catch (err) {
        this.logger.warn('metrics.disk_alert_failed', {
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const apps: AppMetricsSnapshot[] = [];
    const { items: allApps } = this.dbContext.repos.applications.list({ page: 1, limit: 200 });
    const numCpus = Math.max(1, os.cpus().length);

    for (const app of allApps) {
      const latestProc = this.dbContext.repos.processes.findLatestByApplication(app.id);
      let procSample = null;
      let appCpuPercent: number | null = null;
      let uptimeSeconds: number | null = null;

      if (latestProc?.pid && latestProc.status === 'running') {
        procSample = readProcessMetrics(latestProc.pid, latestProc.processStartTime);
        if (procSample && curCpu) {
          const prev = this.prevAppCpu.get(app.id);
          if (prev && prev.startTime === procSample.startTimeTicks && hostTotalDelta > 0) {
            const appDelta = procSample.cpuTicksTotal - prev.ticks;
            if (appDelta >= 0) {
              appCpuPercent =
                Math.round(Math.min(100, (appDelta / hostTotalDelta) * numCpus * 100) * 10) / 10;
            }
          }
          this.prevAppCpu.set(app.id, {
            ticks: procSample.cpuTicksTotal,
            hostTotal: curCpu.total,
            startTime: procSample.startTimeTicks,
          });
        }
        if (latestProc.startedAt) {
          uptimeSeconds = Math.max(
            0,
            Math.floor((this.now().getTime() - Date.parse(latestProc.startedAt)) / 1000),
          );
        }
      }

      let logBytes = 0;
      try {
        const appPaths = getAppPaths(this.homeDir, app.id);
        logBytes = measureDirectorySize(appPaths.logs, appPaths.root, {
          maxEntries: 200,
          maxDepth: 2,
        }).bytes;
      } catch {
        logBytes = 0;
      }

      let lastDeployDurationMs: number | null = null;
      const latestDep = this.dbContext.repos.deployments.listByApplication(app.id, {
        page: 1,
        limit: 1,
      }).items[0];
      if (latestDep?.startedAt && latestDep.finishedAt) {
        const ms = Date.parse(latestDep.finishedAt) - Date.parse(latestDep.startedAt);
        if (Number.isFinite(ms) && ms >= 0) lastDeployDurationMs = ms;
      }

      const snap: AppMetricsSnapshot = {
        applicationId: app.id,
        timestamp,
        pid: procSample?.pid ?? null,
        status: app.status,
        healthy: latestProc?.lastHealthStatus ?? null,
        cpuPercent: appCpuPercent,
        memoryRssBytes: procSample?.rssBytes ?? null,
        threads: procSample?.threads ?? null,
        uptimeSeconds,
        restartCount: latestProc?.restartCount ?? 0,
        logBytes,
        lastDeployDurationMs,
      };

      let list = this.appHistory.get(app.id);
      if (!list) {
        list = [];
        this.appHistory.set(app.id, list);
      }
      pushBounded(list, snap, this.historySize);
      apps.push(snap);
    }

    return { host, apps };
  }

  public getHostMetrics(): {
    latest: HostMetricsSnapshot;
    history: HostMetricsSnapshot[];
    limits: ResourceLimitsDisclosure;
  } {
    if (this.hostHistory.length === 0) {
      this.collect();
    }
    return {
      latest: this.hostHistory[this.hostHistory.length - 1]!,
      history: [...this.hostHistory],
      limits: RESOURCE_LIMITS_DISCLOSURE,
    };
  }

  public getAppMetrics(applicationId: string): {
    latest: AppMetricsSnapshot | null;
    history: AppMetricsSnapshot[];
    limits: ResourceLimitsDisclosure;
  } {
    if (!this.appHistory.has(applicationId)) {
      this.collect();
    }
    const history = this.appHistory.get(applicationId) ?? [];
    return {
      latest: history.length > 0 ? history[history.length - 1]! : null,
      history: [...history],
      limits: RESOURCE_LIMITS_DISCLOSURE,
    };
  }
}
