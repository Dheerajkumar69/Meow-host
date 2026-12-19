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

export interface DiskUsageInfo {
  path: string;
  totalBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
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
