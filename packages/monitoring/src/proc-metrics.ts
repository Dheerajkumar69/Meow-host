import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPathWithinBase } from '@meowdeploy/shared';

export interface HostCpuTotals {
  idle: number;
  total: number;
}

export interface HostMemoryInfo {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface HostSwapInfo {
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface DiskUsageInfo {
  path: string;
  totalBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface MountDiskUsageInfo extends DiskUsageInfo {
  device: string;
  mountPoint: string;
  fsType: string;
}

export interface NetworkInterfaceTotals {
  name: string;
  rxBytes: number;
  txBytes: number;
}

export interface NetworkTotals {
  rxBytes: number;
  txBytes: number;
  interfaces: NetworkInterfaceTotals[];
}

export interface NetworkMetricsInfo {
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  interfaces: NetworkInterfaceTotals[];
}

export interface GpuMetricsInfo {
  index: number;
  name: string;
  utilizationPercent: number | null;
  memoryUtilizationPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  memoryUsedPercent: number | null;
  temperatureCelsius: number | null;
  powerDrawWatts: number | null;
  powerLimitWatts: number | null;
  fanSpeedPercent: number | null;
}

export interface ProcessMetricsSample {
  pid: number;
  startTimeTicks: string;
  cpuTicksTotal: number;
  rssBytes: number;
  threads: number;
  state: string;
}

export interface DirectoryUsageResult {
  bytes: number;
  fileCount: number;
  dirCount: number;
  truncated: boolean;
}

export function readHostCpuTotals(procStatPath = '/proc/stat'): HostCpuTotals | null {
  try {
    const content = fs.readFileSync(procStatPath, 'utf8');
    const firstLine = content.split('\n')[0];
    if (!firstLine || !firstLine.startsWith('cpu ')) return null;
    const nums = firstLine
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((s) => Number.parseInt(s, 10));
    if (nums.length < 4 || nums.some((n) => !Number.isFinite(n))) return null;
    const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
    const total = nums.reduce((sum, n) => sum + n, 0);
    return { idle, total };
  } catch {
    return null;
  }
}

export function computeCpuPercent(prev: HostCpuTotals | null, next: HostCpuTotals | null): number | null {
  if (!prev || !next) return null;
  const totalDelta = next.total - prev.total;
  const idleDelta = next.idle - prev.idle;
  if (totalDelta <= 0) return null;
  const pct = ((totalDelta - Math.max(0, idleDelta)) / totalDelta) * 100;
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

export function readHostMemoryInfo(procMeminfoPath = '/proc/meminfo'): HostMemoryInfo {
  try {
    const content = fs.readFileSync(procMeminfoPath, 'utf8');
    const totalMatch = /^MemTotal:\s+(\d+)\s+kB/m.exec(content);
    const availMatch = /^MemAvailable:\s+(\d+)\s+kB/m.exec(content);
    if (totalMatch?.[1] && availMatch?.[1]) {
      const totalBytes = Number.parseInt(totalMatch[1], 10) * 1024;
      const availableBytes = Number.parseInt(availMatch[1], 10) * 1024;
      const usedBytes = Math.max(0, totalBytes - availableBytes);
      const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
      return { totalBytes, availableBytes, usedBytes, usedPercent };
    }
  } catch {
    // Fall back to os module below.
  }
  const totalBytes = os.totalmem();
  const availableBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return { totalBytes, availableBytes, usedBytes, usedPercent };
}

export function readHostSwapInfo(procMeminfoPath = '/proc/meminfo'): HostSwapInfo | null {
  try {
    const content = fs.readFileSync(procMeminfoPath, 'utf8');
    const totalMatch = /^SwapTotal:\s+(\d+)\s+kB/m.exec(content);
    const freeMatch = /^SwapFree:\s+(\d+)\s+kB/m.exec(content);
    if (!totalMatch?.[1] || !freeMatch?.[1]) return null;
    const totalBytes = Number.parseInt(totalMatch[1], 10) * 1024;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    const freeBytes = Math.min(totalBytes, Number.parseInt(freeMatch[1], 10) * 1024);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = Math.round((usedBytes / totalBytes) * 1000) / 10;
    return { totalBytes, freeBytes, usedBytes, usedPercent };
  } catch {
    return null;
  }
}

const PREFERRED_HWMON_NAMES = new Set([
  'coretemp',
  'k10temp',
  'zenpower',
  'cpu_thermal',
  'k8temp',
  'acpitz',
]);

const PREFERRED_THERMAL_TYPES = new Set([
  'x86_pkg_temp',
  'tctl',
  'tdie',
  'cpu-thermal',
  'soc_thermal',
  'acpitz',
]);

function parseTempMillicelsius(raw: string): number | null {
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(value)) return null;
  const celsius = value / 1000;
  if (celsius <= 0 || celsius >= 150) return null;
  return Math.round(celsius * 10) / 10;
}

export function readCpuTemperatureCelsius(options?: {
  hwmonDir?: string;
  thermalDir?: string;
}): number | null {
  const hwmonDir = options?.hwmonDir ?? '/sys/class/hwmon';
  const thermalDir = options?.thermalDir ?? '/sys/class/thermal';

  // 1. Prefer /sys/class/hwmon CPU sensors (coretemp, k10temp, zenpower, etc.).
  try {
    const entries = fs.readdirSync(hwmonDir).sort();
    let fallbackTemp: number | null = null;
    for (const entry of entries) {
      const base = path.join(hwmonDir, entry);
      let sensorName = '';
      try {
        sensorName = fs.readFileSync(path.join(base, 'name'), 'utf8').trim().toLowerCase();
      } catch {
        continue;
      }
      let files: string[];
      try {
        files = fs.readdirSync(base).filter((f) => /^temp\d+_input$/.test(f)).sort();
      } catch {
        continue;
      }
      for (const file of files) {
        try {
          const temp = parseTempMillicelsius(fs.readFileSync(path.join(base, file), 'utf8'));
          if (temp === null) continue;
          if (PREFERRED_HWMON_NAMES.has(sensorName)) {
            return temp;
          }
          if (fallbackTemp === null) {
            fallbackTemp = temp;
          }
        } catch {
          // Skip unreadable sensor entry.
        }
      }
    }
    if (fallbackTemp !== null) return fallbackTemp;
  } catch {
    // Fall through to thermal_zone.
  }

  // 2. Fallback to /sys/class/thermal/thermal_zone*.
  try {
    const zones = fs
      .readdirSync(thermalDir)
      .filter((name) => name.startsWith('thermal_zone'))
      .sort();
    let fallbackTemp: number | null = null;
    for (const zone of zones) {
      const base = path.join(thermalDir, zone);
      try {
        const temp = parseTempMillicelsius(fs.readFileSync(path.join(base, 'temp'), 'utf8'));
        if (temp === null) continue;
        let zoneType = '';
        try {
          zoneType = fs.readFileSync(path.join(base, 'type'), 'utf8').trim().toLowerCase();
        } catch {
          zoneType = '';
        }
        if (PREFERRED_THERMAL_TYPES.has(zoneType) || zoneType.includes('cpu') || zoneType.includes('pkg')) {
          return temp;
        }
        if (fallbackTemp === null) fallbackTemp = temp;
      } catch {
        // Skip unreadable zone.
      }
    }
    return fallbackTemp;
  } catch {
    return null;
  }
}

const IGNORED_FS_TYPES = new Set([
  'autofs',
  'binfmt_misc',
  'bpf',
  'cgroup',
  'cgroup2',
  'configfs',
  'debugfs',
  'devpts',
  'devtmpfs',
  'efivarfs',
  'fuse.gvfsd-fuse',
  'fuse.lxcfs',
  'fuse.portal',
  'fusectl',
  'hugetlbfs',
  'mqueue',
  'nsfs',
  'overlay',
  'proc',
  'pstore',
  'ramfs',
  'rpc_pipefs',
  'securityfs',
  'selinuxfs',
  'squashfs',
  'sysfs',
  'tmpfs',
  'tracefs',
]);

function unescapeMountPath(raw: string): string {
  return raw
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

export function parseProcMounts(content: string): Array<{ device: string; mountPoint: string; fsType: string }> {
  const results: Array<{ device: string; mountPoint: string; fsType: string }> = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const device = parts[0];
    const mountRaw = parts[1];
    const fsType = parts[2];
    if (!device || !mountRaw || !fsType) continue;
    if (IGNORED_FS_TYPES.has(fsType)) continue;
    if (device.startsWith('/dev/loop')) continue;
    const mountPoint = unescapeMountPath(mountRaw);
    if (
      mountPoint.startsWith('/snap/') ||
      mountPoint === '/boot/efi' ||
      mountPoint.includes('/docker/overlay') ||
      mountPoint.includes('/containerd/')
    ) {
      continue;
    }
    // Keep real block devices and network data mounts (nfs/cifs/gluster/lustre/ceph/fuse).
    const isRealDevice = device.startsWith('/') || fsType.startsWith('nfs') || fsType === 'cifs' || fsType === 'ceph';
    if (!isRealDevice) continue;
    results.push({ device, mountPoint, fsType });
  }
  return results;
}

export function readAllDiskUsages(options?: {
  procMountsPath?: string;
  fallbackPath?: string;
  statfs?: (mountPoint: string) => DiskUsageInfo | null;
}): MountDiskUsageInfo[] {
  const procMountsPath = options?.procMountsPath ?? '/proc/mounts';
  const statfs = options?.statfs ?? readDiskUsage;
  const byDevice = new Map<string, MountDiskUsageInfo>();

  try {
    const content = fs.readFileSync(procMountsPath, 'utf8');
    const candidates = parseProcMounts(content);
    for (const candidate of candidates) {
      const existing = byDevice.get(candidate.device);
      // Prefer `/` or the shortest mount path when a device is bind-mounted multiple times.
      if (existing) {
        if (existing.mountPoint === '/') continue;
        if (candidate.mountPoint !== '/' && candidate.mountPoint.length >= existing.mountPoint.length) {
          continue;
        }
      }
      const usage = statfs(candidate.mountPoint);
      if (!usage || usage.totalBytes <= 0) continue;
      byDevice.set(candidate.device, {
        ...usage,
        device: candidate.device,
        mountPoint: candidate.mountPoint,
        fsType: candidate.fsType,
      });
    }
  } catch {
    // Fall through to fallback path if /proc/mounts is unavailable.
  }

  if (byDevice.size === 0 && options?.fallbackPath) {
    const usage = statfs(options.fallbackPath);
    if (usage && usage.totalBytes > 0) {
      byDevice.set(options.fallbackPath, {
        ...usage,
        device: 'unknown',
        mountPoint: options.fallbackPath,
        fsType: 'unknown',
      });
    }
  }

  return Array.from(byDevice.values()).sort((a, b) => {
    if (a.mountPoint === '/') return -1;
    if (b.mountPoint === '/') return 1;
    if (b.totalBytes !== a.totalBytes) return b.totalBytes - a.totalBytes;
    return a.mountPoint.localeCompare(b.mountPoint);
  });
}

export function readNetworkTotals(procNetDevPath = '/proc/net/dev'): NetworkTotals | null {
  try {
    const content = fs.readFileSync(procNetDevPath, 'utf8');
    const lines = content.split('\n').slice(2);
    let rxBytes = 0;
    let txBytes = 0;
    const interfaces: NetworkInterfaceTotals[] = [];

    for (const line of lines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = line.slice(0, colonIdx).trim();
      if (!name || name === 'lo') continue;
      const fields = line.slice(colonIdx + 1).trim().split(/\s+/);
      const rx = Number.parseInt(fields[0] ?? '', 10);
      const tx = Number.parseInt(fields[8] ?? '', 10);
      if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
      rxBytes += rx;
      txBytes += tx;
      interfaces.push({ name, rxBytes: rx, txBytes: tx });
    }

    return { rxBytes, txBytes, interfaces };
  } catch {
    return null;
  }
}

function parseOptionalMetricNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('[') || trimmed.toLowerCase() === 'n/a') return null;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 10) / 10;
}

export function parseNvidiaSmiCsv(stdout: string): GpuMetricsInfo[] {
  const gpus: GpuMetricsInfo[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(',').map((c) => c.trim());
    if (cols.length < 7) continue;
    const index = Number.parseInt(cols[0] ?? '', 10);
    if (!Number.isInteger(index) || index < 0) continue;
    const name = cols[1] || `GPU ${index}`;
    const utilizationPercent = parseOptionalMetricNumber(cols[2]);
    const memoryUtilizationPercent = parseOptionalMetricNumber(cols[3]);
    const memUsedMiB = parseOptionalMetricNumber(cols[4]);
    const memTotalMiB = parseOptionalMetricNumber(cols[5]);
    const temperatureCelsius = parseOptionalMetricNumber(cols[6]);
    const powerDrawWatts = parseOptionalMetricNumber(cols[7]);
    const powerLimitWatts = parseOptionalMetricNumber(cols[8]);
    const fanSpeedPercent = parseOptionalMetricNumber(cols[9]);

    const memoryUsedBytes = memUsedMiB !== null ? Math.round(memUsedMiB * 1024 * 1024) : null;
    const memoryTotalBytes = memTotalMiB !== null ? Math.round(memTotalMiB * 1024 * 1024) : null;
    const memoryUsedPercent =
      memoryUsedBytes !== null && memoryTotalBytes !== null && memoryTotalBytes > 0
        ? Math.round((memoryUsedBytes / memoryTotalBytes) * 1000) / 10
        : null;

    gpus.push({
      index,
      name,
      utilizationPercent,
      memoryUtilizationPercent,
      memoryUsedBytes,
      memoryTotalBytes,
      memoryUsedPercent,
      temperatureCelsius,
      powerDrawWatts,
      powerLimitWatts,
      fanSpeedPercent,
    });
  }
  return gpus;
}

export function readNvidiaGpuMetrics(timeoutMs = 2_500): Promise<{ available: boolean; gpus: GpuMetricsInfo[] }> {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      [
        '--query-gpu=index,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed',
        '--format=csv,noheader,nounits',
      ],
      { timeout: timeoutMs, maxBuffer: 512 * 1024, shell: false },
      (err, stdout) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          resolve({ available: code !== 'ENOENT', gpus: [] });
          return;
        }
        resolve({ available: true, gpus: parseNvidiaSmiCsv(String(stdout ?? '')) });
      },
    );
  });
}

export function readDiskUsage(targetPath: string): DiskUsageInfo | null {
  try {
    const stats = fs.statfsSync(targetPath);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bfree) * Number(stats.bsize);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    return {
      path: targetPath,
      totalBytes,
      freeBytes,
      availableBytes,
      usedBytes,
      usedPercent,
    };
  } catch {
    return null;
  }
}

export function parseProcessStatForMetrics(raw: string): {
  pid: number;
  state: string;
  utime: number;
  stime: number;
  startTimeTicks: string;
} | null {
  const trimmed = raw.trim();
  const openIdx = trimmed.indexOf('(');
  const closeIdx = trimmed.lastIndexOf(')');
  if (openIdx <= 0 || closeIdx <= openIdx) return null;
  const pid = Number.parseInt(trimmed.slice(0, openIdx).trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const fields = trimmed.slice(closeIdx + 1).trim().split(/\s+/);
  // After ')': 0=state(3), 11=utime(14), 12=stime(15), 19=starttime(22).
  const state = fields[0];
  const utime = Number.parseInt(fields[11] ?? '', 10);
  const stime = Number.parseInt(fields[12] ?? '', 10);
  const startTimeTicks = fields[19];
  if (
    !state ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime) ||
    !startTimeTicks ||
    !/^\d+$/.test(startTimeTicks)
  ) {
    return null;
  }
  return { pid, state, utime, stime, startTimeTicks };
}

/**
 * Reads `/proc/<pid>/stat` and `/proc/<pid>/status` while validating `expectedStartTime`
 * so recycled PIDs never attribute another process's metrics to an application.
 */
export function readProcessMetrics(
  pid: number,
  expectedStartTime?: string | null,
): ProcessMetricsSample | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const rawStat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parsed = parseProcessStatForMetrics(rawStat);
    if (!parsed) return null;
    if (expectedStartTime && parsed.startTimeTicks !== expectedStartTime) {
      return null;
    }

    let rssBytes = 0;
    let threads = 1;
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (rssMatch?.[1]) rssBytes = Number.parseInt(rssMatch[1], 10) * 1024;
      const thrMatch = /^Threads:\s+(\d+)/m.exec(status);
      if (thrMatch?.[1]) threads = Number.parseInt(thrMatch[1], 10);
    } catch {
      // Ignore partial /proc/<pid>/status read race.
    }

    return {
      pid: parsed.pid,
      startTimeTicks: parsed.startTimeTicks,
      cpuTicksTotal: parsed.utime + parsed.stime,
      rssBytes,
      threads,
      state: parsed.state,
    };
  } catch {
    return null;
  }
}

export function countUserProcesses(procRoot = '/proc'): number {
  try {
    let count = 0;
    for (const name of fs.readdirSync(procRoot)) {
      if (/^\d+$/.test(name)) count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Bounded, symlink-safe directory size measurement.
 * Never follows symlinks and stops safely at `maxEntries` or `maxDepth`.
 */
export function measureDirectorySize(
  rootDir: string,
  allowedBaseDir: string,
  options: { maxEntries?: number; maxDepth?: number } = {},
): DirectoryUsageResult {
  const safeRoot = assertPathWithinBase(allowedBaseDir, rootDir);
  if (!fs.existsSync(safeRoot)) {
    return { bytes: 0, fileCount: 0, dirCount: 0, truncated: false };
  }

  const maxEntries = options.maxEntries ?? 10_000;
  const maxDepth = options.maxDepth ?? 12;
  let bytes = 0;
  let fileCount = 0;
  let dirCount = 0;
  let visited = 0;
  let truncated = false;

  const stack: Array<{ dir: string; depth: number }> = [{ dir: safeRoot, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of entries) {
      visited += 1;
      if (visited > maxEntries) {
        truncated = true;
        return { bytes, fileCount, dirCount, truncated };
      }
      // Never follow symlinks when measuring persistent volumes or logs.
      if (dirent.isSymbolicLink()) continue;

      const fullPath = path.join(current.dir, dirent.name);
      if (dirent.isDirectory()) {
        dirCount += 1;
        if (current.depth < maxDepth) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        } else {
          truncated = true;
        }
      } else if (dirent.isFile()) {
        fileCount += 1;
        try {
          bytes += fs.lstatSync(fullPath).size;
        } catch {
          // File may have been removed mid-scan.
        }
      }
    }
  }

  return { bytes, fileCount, dirCount, truncated };
}
