import fs from 'node:fs';

export interface ParsedProcStat {
  pid: number;
  comm: string;
  state: string;
  startTimeTicks: string;
  isZombie: boolean;
}

export interface ProcessIdentity extends ParsedProcStat {
  uid: number | null;
}

/**
 * Safely parses Linux `/proc/<pid>/stat`.
 * Process `comm` (field 2) can contain spaces and parentheses, so we locate the
 * FIRST '(' and the LAST ')' before splitting the remaining fields.
 */
export function parseProcStat(raw: string): ParsedProcStat | null {
  const trimmed = raw.trim();
  const openIdx = trimmed.indexOf('(');
  const closeIdx = trimmed.lastIndexOf(')');
  if (openIdx <= 0 || closeIdx <= openIdx) return null;

  const pidStr = trimmed.slice(0, openIdx).trim();
  const pid = Number.parseInt(pidStr, 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const comm = trimmed.slice(openIdx + 1, closeIdx);
  const rest = trimmed.slice(closeIdx + 1).trim();
  if (rest.length === 0) return null;

  const fields = rest.split(/\s+/);
  // After ')': index 0 = field 3 (state), index 19 = field 22 (starttime in clock ticks).
  const state = fields[0];
  const startTimeTicks = fields[19];
  if (!state || !startTimeTicks || !/^\d+$/.test(startTimeTicks)) {
    return null;
  }

  return {
    pid,
    comm,
    state,
    startTimeTicks,
    isZombie: state === 'Z',
  };
}

function readProcUid(pid: number): number | null {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^Uid:\s+(\d+)/m.exec(status);
    if (!match || !match[1]) return null;
    const uid = Number.parseInt(match[1], 10);
    return Number.isInteger(uid) ? uid : null;
  } catch {
    return null;
  }
}

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const rawStat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parsed = parseProcStat(rawStat);
    if (!parsed) return null;
    return {
      ...parsed,
      uid: readProcUid(pid),
    };
  } catch {
    return null;
  }
}

export interface ProcessIdentityCheckResult {
  alive: boolean;
  identityMatch: boolean;
  isZombie: boolean;
  identity: ProcessIdentity | null;
  reason?: string;
}

export function isSameProcess(expected: {
  pid: number;
  startTime: string;
  expectedUid?: number;
}): ProcessIdentityCheckResult {
  const identity = readProcessIdentity(expected.pid);
  if (!identity) {
    return {
      alive: false,
      identityMatch: false,
      isZombie: false,
      identity: null,
      reason: 'Process does not exist.',
    };
  }

  if (identity.isZombie) {
    return {
      alive: false,
      identityMatch: identity.startTimeTicks === expected.startTime,
      isZombie: true,
      identity,
      reason: 'Process is a zombie (exited, awaiting reap).',
    };
  }

  const requiredUid =
    expected.expectedUid !== undefined
      ? expected.expectedUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : undefined;

  if (requiredUid !== undefined && identity.uid !== null && identity.uid !== requiredUid) {
    return {
      alive: true,
      identityMatch: false,
      isZombie: false,
      identity,
      reason: `Process UID mismatch (expected ${requiredUid}, got ${identity.uid}).`,
    };
  }

  if (identity.startTimeTicks !== expected.startTime) {
    return {
      alive: true,
      identityMatch: false,
      isZombie: false,
      identity,
      reason: 'Process start time mismatch (PID appears to have been reused).',
    };
  }

  return {
    alive: true,
    identityMatch: true,
    isZombie: false,
    identity,
  };
}

export function signalProcess(
  pid: number,
  signal: NodeJS.Signals,
  options?: { processGroup?: boolean },
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const useGroup = options?.processGroup ?? true;

  if (useGroup) {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') {
        // Fallback to direct PID in case the process was not a process-group leader.
        try {
          process.kill(pid, signal);
          return true;
        } catch {
          return false;
        }
      }
      if (code === 'EPERM') {
        return false;
      }
    }
  }

  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export interface TerminateResult {
  terminated: boolean;
  forcedKill: boolean;
  identityMismatch: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function terminateVerifiedProcess(options: {
  pid: number;
  startTime: string;
  gracefulTimeoutMs?: number;
  pollIntervalMs?: number;
  processGroup?: boolean;
}): Promise<TerminateResult> {
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 5_000;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const processGroup = options.processGroup ?? true;

  const initial = isSameProcess({ pid: options.pid, startTime: options.startTime });
  if (!initial.alive) {
    return { terminated: true, forcedKill: false, identityMismatch: false };
  }
  if (!initial.identityMatch) {
    // Refuse to signal an unverified / reused PID.
    return { terminated: false, forcedKill: false, identityMismatch: true };
  }

  signalProcess(options.pid, 'SIGTERM', { processGroup });

  const deadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    const check = isSameProcess({ pid: options.pid, startTime: options.startTime });
    if (!check.alive || !check.identityMatch) {
      return { terminated: true, forcedKill: false, identityMismatch: false };
    }
  }

  // Re-verify identity right before escalating to SIGKILL.
  const beforeKill = isSameProcess({ pid: options.pid, startTime: options.startTime });
  if (!beforeKill.alive) {
    return { terminated: true, forcedKill: false, identityMismatch: false };
  }
  if (!beforeKill.identityMatch) {
    return { terminated: false, forcedKill: false, identityMismatch: true };
  }

  signalProcess(options.pid, 'SIGKILL', { processGroup });

  const killDeadline = Date.now() + 2_000;
  while (Date.now() < killDeadline) {
    await sleep(pollIntervalMs);
    const check = isSameProcess({ pid: options.pid, startTime: options.startTime });
    if (!check.alive || !check.identityMatch) {
      return { terminated: true, forcedKill: true, identityMismatch: false };
    }
  }

  return { terminated: false, forcedKill: true, identityMismatch: false };
}
