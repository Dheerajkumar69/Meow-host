import { spawn, type ChildProcess } from 'node:child_process';
import { PathSecurityError } from './errors.js';
import { assertPathWithinBase } from './paths.js';
import { redactString } from './redaction.js';

export const DEFAULT_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TERM',
] as const;

const PLATFORM_BLOCKED_ENV_PREFIXES = ['MEOWDEPLOY_MASTER_KEY', 'MEOWDEPLOY_ENCRYPTION_KEY'] as const;
const PLATFORM_BLOCKED_ENV_KEYS = new Set([
  'MEOWDEPLOY_SETUP_TOKEN',
  'LD_PRELOAD',
  'LD_AUDIT',
]);

export interface SanitizedEnvOptions {
  baseEnv?: Readonly<Record<string, string | undefined>>;
  allowlist?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  blockedKeys?: readonly string[];
  blockedPrefixes?: readonly string[];
  allowLdPreload?: boolean;
}

/**
 * Constructs a minimal allowlisted environment map and prevents platform
 * master keys, setup tokens, or caller-blocked keys from leaking into children.
 */
export function buildSanitizedEnv(options: SanitizedEnvOptions = {}): Record<string, string> {
  const baseEnv = options.baseEnv ?? process.env;
  const allowlist = options.allowlist ?? DEFAULT_ENV_ALLOWLIST;
  const extraBlockedKeys = new Set(options.blockedKeys ?? []);
  const extraBlockedPrefixes = options.blockedPrefixes ?? [];

  const isBlocked = (key: string): boolean => {
    if (!options.allowLdPreload && PLATFORM_BLOCKED_ENV_KEYS.has(key)) return true;
    if (options.allowLdPreload && key === 'MEOWDEPLOY_SETUP_TOKEN') return true;
    if (extraBlockedKeys.has(key)) return true;
    for (const prefix of PLATFORM_BLOCKED_ENV_PREFIXES) {
      if (key.startsWith(prefix)) return true;
    }
    for (const prefix of extraBlockedPrefixes) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  const out: Record<string, string> = {};
  for (const key of allowlist) {
    if (isBlocked(key)) continue;
    const value = baseEnv[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  if (!out.PATH) {
    out.PATH = '/usr/local/bin:/usr/bin:/bin';
  }

  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) continue;
      if (key.includes('\0') || key.includes('=')) continue;
      if (isBlocked(key)) continue;
      out[key] = value;
    }
  }

  return out;
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid || pid <= 0) return;
  try {
    // Negative PID targets the detached child's entire POSIX process group.
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

class BoundedLineDecoder {
  private remainder = '';
  private readonly maxLineLength: number;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly extraSecrets: readonly string[],
    maxLineLength: number,
  ) {
    this.maxLineLength = maxLineLength;
  }

  public push(chunk: string): void {
    let data = this.remainder + chunk;
    let newlineIdx = data.indexOf('\n');
    while (newlineIdx !== -1) {
      let line = data.slice(0, newlineIdx);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.emit(line);
      data = data.slice(newlineIdx + 1);
      newlineIdx = data.indexOf('\n');
    }

    // Prevent a newline-free stream from growing memory unboundedly.
    while (data.length > this.maxLineLength) {
      this.emit(data.slice(0, this.maxLineLength));
      data = data.slice(this.maxLineLength);
    }
    this.remainder = data;
  }

  public flush(): void {
    if (this.remainder.length > 0) {
      let line = this.remainder;
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.remainder = '';
      this.emit(line);
    }
  }

  private emit(rawLine: string): void {
    this.onLine(redactString(rawLine, this.extraSecrets));
  }
}

export interface SafeCommandOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  allowedCwdBase?: string;
  env?: Readonly<Record<string, string | undefined>>;
  envAllowlist?: readonly string[];
  blockedEnvKeys?: readonly string[];
  blockedEnvPrefixes?: readonly string[];
  extraSecrets?: readonly string[];
  timeoutMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  maxCapturedBytes?: number;
  maxLineLength?: number;
  overflowBehavior?: 'kill' | 'truncate';
  signal?: AbortSignal;
  stdin?: string | Uint8Array;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onStdoutChunk?: (chunk: Buffer) => void;
}

export interface SafeCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  totalOutputBytes: number;
}

/**
 * Executes an external command safely using an explicit argument array (`shell: false`),
 * isolated process group, allowlisted environment, timeout, AbortSignal cancellation,
 * bounded memory/output caps, and automatic secret redaction for logs and captured output.
 */
export function runSafeCommand(options: SafeCommandOptions): Promise<SafeCommandResult> {
  if (!options.command || options.command.includes('\0')) {
    throw new PathSecurityError('Command executable must be a non-empty string without null bytes.');
  }
  const args = options.args ?? [];
  for (const arg of args) {
    if (arg.includes('\0')) {
      throw new PathSecurityError('Command argument must not contain null bytes.');
    }
  }

  let resolvedCwd = options.cwd;
  if (options.allowedCwdBase !== undefined) {
    if (!resolvedCwd) {
      throw new PathSecurityError('Explicit cwd is required when allowedCwdBase is set.');
    }
    resolvedCwd = assertPathWithinBase(options.allowedCwdBase, resolvedCwd);
  }

  const extraSecrets = options.extraSecrets ?? [];
  const timeoutMs = options.timeoutMs ?? 60_000;
  const killGraceMs = options.killGraceMs ?? 3_000;
  const maxOutputBytes = options.maxOutputBytes ?? 10 * 1024 * 1024;
  const maxCapturedBytes = options.maxCapturedBytes ?? 1024 * 1024;
  const maxLineLength = options.maxLineLength ?? 64 * 1024;
  const overflowBehavior = options.overflowBehavior ?? 'kill';

  const env = buildSanitizedEnv({
    ...(options.envAllowlist !== undefined ? { allowlist: options.envAllowlist } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.blockedEnvKeys !== undefined ? { blockedKeys: options.blockedEnvKeys } : {}),
    ...(options.blockedEnvPrefixes !== undefined
      ? { blockedPrefixes: options.blockedEnvPrefixes }
      : {}),
  });

  const startedAt = Date.now();

  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled: true,
      outputTruncated: false,
      stdout: '',
      stderr: '',
      durationMs: 0,
      totalOutputBytes: 0,
    });
  }

  return new Promise<SafeCommandResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let outputTruncated = false;
    let terminating = false;
    let totalOutputBytes = 0;
    let capturedStdoutBytes = 0;
    let capturedStderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timeoutTimer: NodeJS.Timeout | null = null;
    let forceKillTimer: NodeJS.Timeout | null = null;

    const stdoutDecoder = options.onStdoutLine
      ? new BoundedLineDecoder(options.onStdoutLine, extraSecrets, maxLineLength)
      : null;
    const stderrDecoder = options.onStderrLine
      ? new BoundedLineDecoder(options.onStderrLine, extraSecrets, maxLineLength)
      : null;

    const child = spawn(options.command, args, {
      ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
      env,
      shell: false,
      detached: true,
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const beginTermination = () => {
      if (terminating) return;
      terminating = true;
      signalProcessGroup(child, 'SIGTERM');
      forceKillTimer = setTimeout(() => {
        signalProcessGroup(child, 'SIGKILL');
      }, killGraceMs);
      forceKillTimer.unref?.();
    };

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      beginTermination();
    };

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      options.signal?.removeEventListener('abort', onAbort);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        beginTermination();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    const handleStreamData = (
      chunk: Buffer,
      stream: 'stdout' | 'stderr',
    ) => {
      totalOutputBytes += chunk.byteLength;
      if (totalOutputBytes > maxOutputBytes) {
        outputTruncated = true;
        if (overflowBehavior === 'kill') {
          beginTermination();
          return;
        }
        return;
      }

      if (stream === 'stdout') {
        options.onStdoutChunk?.(chunk);
        if (capturedStdoutBytes < maxCapturedBytes && !options.onStdoutChunk) {
          const remaining = maxCapturedBytes - capturedStdoutBytes;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          stdoutChunks.push(slice);
          capturedStdoutBytes += slice.byteLength;
        }
        stdoutDecoder?.push(chunk.toString('utf8'));
      } else {
        if (capturedStderrBytes < maxCapturedBytes) {
          const remaining = maxCapturedBytes - capturedStderrBytes;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          stderrChunks.push(slice);
          capturedStderrBytes += slice.byteLength;
        }
        stderrDecoder?.push(chunk.toString('utf8'));
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => handleStreamData(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => handleStreamData(chunk, 'stderr'));

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Child may exit before reading all stdin.
      });
      child.stdin.end(options.stdin);
    }

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdoutDecoder?.flush();
      stderrDecoder?.flush();

      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8');

      resolve({
        exitCode: code,
        signal,
        timedOut,
        cancelled,
        outputTruncated,
        stdout: redactString(rawStdout, extraSecrets),
        stderr: redactString(rawStderr, extraSecrets),
        durationMs: Date.now() - startedAt,
        totalOutputBytes,
      });
    });
  });
}
