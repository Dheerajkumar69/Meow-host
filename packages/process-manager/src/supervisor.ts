import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ProcessesRepository,
  RuntimeProcessStatus,
} from '@meowdeploy/database';
import {
  BoundedLogBuffer,
  createLogger,
  FileLogSink,
  type LogEntry,
  type Logger,
} from '@meowdeploy/logging';
import {
  assertPathWithinBase,
  ConflictError,
  HealthCheckConfigSchema,
  NotFoundError,
  TypedEventBus,
  ValidationError,
  type HealthCheckConfig,
  type PlatformEventMap,
  type RestartPolicy,
} from '@meowdeploy/shared';
import { RestartTracker } from './backoff.js';
import { HealthMonitor, type HealthCheckResult } from './health-check.js';
import type { PortAllocator } from './port-allocator.js';
import {
  isSameProcess,
  readProcessIdentity,
  terminateVerifiedProcess,
} from './process-identity.js';

const BASE_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM'] as const;

export interface ManagedProcessSpec {
  appId: string;
  /** Optional supervisor slot key (defaults to appId); used for candidate processes while keeping appId FK-safe. */
  processKey?: string;
  deploymentId?: string | null;
  command: string[];
  cwd: string;
  /** Optional base directory containment check for cwd. */
  allowedCwdBase?: string;
  env?: Record<string, string>;
  /** Extra secret strings to redact from stdout/stderr logs. */
  secretValues?: string[];
  host?: string;
  port?: number;
  allocatePort?: boolean;
  portPurpose?: 'app' | 'candidate' | 'preview' | 'service';
  healthCheck?: Partial<HealthCheckConfig>;
  healthCheckCommand?: string[];
  restartPolicy?: RestartPolicy;
  maxRestarts?: number;
  gracefulTimeoutMs?: number;
  logFilePath?: string;
  logBufferSize?: number;
  backoffBaseDelayMs?: number;
  backoffMaxDelayMs?: number;
  stableUptimeMs?: number;
}

export interface ManagedProcessStatus {
  appId: string;
  processKey?: string;
  processRecordId: string;
  deploymentId: string | null;
  pid: number | null;
  processStartTime: string | null;
  status: RuntimeProcessStatus;
  host: string;
  internalPort: number | null;
  restartCount: number;
  healthy: boolean | null;
  lastHealthCheck: HealthCheckResult | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  adopted: boolean;
  command: string[];
}

export interface RecoveryReport {
  adopted: Array<{ appId: string; pid: number; internalPort: number | null; processRecordId: string }>;
  staleMarked: Array<{ appId: string; processRecordId: string; reason: string }>;
  portsReleased: number;
}

interface ManagedEntry {
  appId: string;
  slotKey: string;
  processRecordId: string;
  spec: ManagedProcessSpec;
  host: string;
  internalPort: number | null;
  ownsPortAllocation: boolean;
  pid: number | null;
  processStartTime: string | null;
  status: RuntimeProcessStatus;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  adopted: boolean;
  intentionalStop: boolean;
  child: ChildProcess | null;
  healthMonitor: HealthMonitor | null;
  lastHealthCheck: HealthCheckResult | null;
  restartTracker: RestartTracker;
  backoffTimer: NodeJS.Timeout | null;
  logBuffer: BoundedLogBuffer;
  logFileSink: FileLogSink | null;
  appLogger: Logger;
  stdoutRemainder: string;
  stderrRemainder: string;
}

function buildIsolatedChildEnv(
  spec: ManagedProcessSpec,
  host: string,
  port: number | null,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (!env.PATH) {
    env.PATH = '/usr/local/bin:/usr/bin:/bin';
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (k.startsWith('MEOWDEPLOY_MASTER_KEY') || k === 'MEOWDEPLOY_SETUP_TOKEN') {
        continue;
      }
      env[k] = v;
    }
  }
  env.HOST = host;
  if (port !== null) {
    env.PORT = String(port);
  }
  return env;
}

function toPublicStatus(entry: ManagedEntry): ManagedProcessStatus {
  return {
    appId: entry.appId,
    processKey: entry.slotKey,
    processRecordId: entry.processRecordId,
    deploymentId: entry.spec.deploymentId ?? null,
    pid: entry.pid,
    processStartTime: entry.processStartTime,
    status: entry.status,
    host: entry.host,
    internalPort: entry.internalPort,
    restartCount: entry.restartTracker.attempts,
    healthy: entry.healthMonitor ? entry.healthMonitor.healthy : null,
    lastHealthCheck: entry.lastHealthCheck,
    startedAt: entry.startedAt,
    stoppedAt: entry.stoppedAt,
    exitCode: entry.exitCode,
    adopted: entry.adopted,
    command: [...entry.spec.command],
  };
}

export interface ProcessSupervisorOptions {
  processesRepo: ProcessesRepository;
  portAllocator: PortAllocator;
  logger: Logger;
  eventBus?: TypedEventBus<PlatformEventMap>;
  defaultGracefulTimeoutMs?: number;
  /** Optional mapper returning the supervisor slot key (e.g. `preview:<appId>:<pr>`) for recovered processes. */
  resolveSlotKey?: (record: { applicationId: string; deploymentId: string | null }) => string;
}

export class ProcessSupervisor {
  private readonly processesRepo: ProcessesRepository;
  private readonly portAllocator: PortAllocator;
  private readonly logger: Logger;
  private readonly eventBus: TypedEventBus<PlatformEventMap> | undefined;
  private readonly defaultGracefulTimeoutMs: number;
  private readonly resolveSlotKey:
    | ((record: { applicationId: string; deploymentId: string | null }) => string)
    | undefined;

  private readonly entries = new Map<string, ManagedEntry>();
  private readonly appLocks = new Map<string, Promise<unknown>>();
  private shuttingDown = false;

  constructor(options: ProcessSupervisorOptions) {
    this.processesRepo = options.processesRepo;
    this.portAllocator = options.portAllocator;
    this.logger = options.logger.child('supervisor');
    this.eventBus = options.eventBus;
    this.defaultGracefulTimeoutMs = options.defaultGracefulTimeoutMs ?? 5_000;
    this.resolveSlotKey = options.resolveSlotKey;
  }

  private async withAppLock<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.appLocks.get(appId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    this.appLocks.set(appId, run);
    try {
      return await run;
    } finally {
      if (this.appLocks.get(appId) === run) {
        this.appLocks.delete(appId);
      }
    }
  }

  private emitProcessState(entry: ManagedEntry): void {
    this.eventBus?.emit('process.state_changed', {
      appId: entry.appId,
      pid: entry.pid,
      status: entry.status,
      exitCode: entry.exitCode,
      timestamp: new Date().toISOString(),
    });
  }

  private emitHealth(entry: ManagedEntry, healthy: boolean, message: string): void {
    this.eventBus?.emit('process.health_changed', {
      appId: entry.appId,
      healthy,
      message,
      timestamp: new Date().toISOString(),
    });
  }

  private attachOutputPipes(entry: ManagedEntry, child: ChildProcess): void {
    const flushLines = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const combined = (stream === 'stdout' ? entry.stdoutRemainder : entry.stderrRemainder) + text;
      const parts = combined.split(/\r?\n/);
      const remainder = parts.pop() ?? '';
      if (stream === 'stdout') {
        entry.stdoutRemainder = remainder;
      } else {
        entry.stderrRemainder = remainder;
      }
      for (const line of parts) {
        if (line.length === 0) continue;
        entry.appLogger.log(stream === 'stderr' ? 'warn' : 'info', line, { stream });
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => flushLines('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => flushLines('stderr', chunk));
  }

  private createEntryLoggers(spec: ManagedProcessSpec): {
    logBuffer: BoundedLogBuffer;
    logFileSink: FileLogSink | null;
    appLogger: Logger;
  } {
    const logBuffer = new BoundedLogBuffer(spec.logBufferSize ?? 500);
    const logFileSink = spec.logFilePath ? new FileLogSink(spec.logFilePath) : null;
    const sinks = logFileSink ? [logFileSink] : [];
    const appLogger = createLogger({
      level: 'debug',
      component: `app.${spec.appId}`,
      buffer: logBuffer,
      sinks,
      extraSecrets: spec.secretValues ?? [],
    });
    return { logBuffer, logFileSink, appLogger };
  }

  private startHealthMonitor(entry: ManagedEntry): void {
    entry.healthMonitor?.stop();
    const healthConfig = HealthCheckConfigSchema.parse(entry.spec.healthCheck ?? {});
    const monitor = new HealthMonitor({
      config: healthConfig,
      getTarget: () => ({
        host: entry.host,
        port: entry.internalPort,
        pid: entry.pid,
        processStartTime: entry.processStartTime,
        ...(entry.spec.healthCheckCommand ? { command: entry.spec.healthCheckCommand } : {}),
        cwd: entry.spec.cwd,
        ...(entry.spec.env ? { env: entry.spec.env } : {}),
      }),
      onCheck: (result) => {
        entry.lastHealthCheck = result;
        this.processesRepo.updateHealth(
          entry.processRecordId,
          result.healthy ? 'healthy' : 'unhealthy',
          result.checkedAt,
        );
      },
      onTransition: (healthy, result) => {
        this.emitHealth(entry, healthy, result.message);
        entry.appLogger.info(
          healthy ? 'Application health check recovered.' : 'Application health check failed.',
          { message: result.message, type: result.type },
        );
      },
    });
    entry.healthMonitor = monitor;
    monitor.start();
  }

  private spawnIntoEntry(entry: ManagedEntry): void {
    const executable = entry.spec.command[0]!;
    const args = entry.spec.command.slice(1);
    const childEnv = buildIsolatedChildEnv(entry.spec, entry.host, entry.internalPort);

    entry.status = 'starting';
    entry.intentionalStop = false;
    entry.adopted = false;
    entry.stdoutRemainder = '';
    entry.stderrRemainder = '';
    entry.exitCode = null;
    entry.stoppedAt = null;
    this.emitProcessState(entry);

    const child = spawn(executable, args, {
      cwd: entry.spec.cwd,
      env: childEnv,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    entry.child = child;
    const pid = child.pid ?? null;
    entry.pid = pid;

    const procIdentity = pid ? readProcessIdentity(pid) : null;
    entry.processStartTime = procIdentity?.startTimeTicks ?? null;
    entry.startedAt = new Date().toISOString();
    entry.restartTracker.markStarted();

    this.attachOutputPipes(entry, child);

    if (pid) {
      entry.status = 'running';
      this.processesRepo.updateStatus(entry.processRecordId, 'running', {
        pid,
        processStartTime: entry.processStartTime,
        internalPort: entry.internalPort,
        startedAt: entry.startedAt,
        stoppedAt: null,
        exitCode: null,
      });
      this.emitProcessState(entry);
      this.startHealthMonitor(entry);
    }

    child.once('error', (err) => {
      entry.appLogger.error('Child process spawn error.', { message: err.message });
      if (entry.child === child) {
        entry.child = null;
        this.handleChildExit(entry, null, err.message);
      }
    });

    child.once('exit', (code, signal) => {
      if (entry.stdoutRemainder.length > 0) {
        entry.appLogger.info(entry.stdoutRemainder, { stream: 'stdout' });
        entry.stdoutRemainder = '';
      }
      if (entry.stderrRemainder.length > 0) {
        entry.appLogger.warn(entry.stderrRemainder, { stream: 'stderr' });
        entry.stderrRemainder = '';
      }
      if (entry.child === child) {
        entry.child = null;
        entry.appLogger.info('Child process exited.', { code, signal });
        this.handleChildExit(entry, code, signal ? `signal ${signal}` : undefined);
      }
    });
  }

  private handleChildExit(entry: ManagedEntry, exitCode: number | null, reason?: string): void {
    entry.healthMonitor?.stop();
    entry.healthMonitor = null;
    entry.exitCode = exitCode;
    entry.stoppedAt = new Date().toISOString();

    if (entry.intentionalStop || this.shuttingDown) {
      if (entry.intentionalStop) {
        entry.status = 'stopped';
        this.processesRepo.markStopped(entry.processRecordId, exitCode);
        this.emitProcessState(entry);
      }
      return;
    }

    entry.status = 'crashed';
    this.processesRepo.markCrashed(entry.processRecordId, exitCode);
    this.emitProcessState(entry);

    const decision = entry.restartTracker.recordExit(exitCode);
    if (!decision.shouldRestart) {
      entry.appLogger.warn('Process exited and will not be restarted.', {
        reason: decision.reason,
        exitCode,
        detail: reason,
      });
      if (entry.ownsPortAllocation && entry.internalPort !== null) {
        this.portAllocator.release(entry.internalPort);
        entry.ownsPortAllocation = false;
      }
      return;
    }

    this.processesRepo.incrementRestartCount(entry.processRecordId);
    entry.appLogger.warn('Scheduling automatic process restart with exponential backoff.', {
      attempt: decision.attempt,
      delayMs: decision.delayMs,
      exitCode,
    });

    entry.backoffTimer = setTimeout(() => {
      entry.backoffTimer = null;
      if (entry.intentionalStop || this.shuttingDown) return;
      void this.withAppLock(entry.slotKey, async () => {
        if (entry.intentionalStop || this.shuttingDown) return;
        if (entry.spec.allocatePort && !entry.ownsPortAllocation) {
          const alloc = await this.portAllocator.allocate({
            applicationId: entry.appId,
            deploymentId: entry.spec.deploymentId ?? null,
            purpose: entry.spec.portPurpose ?? 'app',
            host: entry.host,
          });
          entry.internalPort = alloc.port;
          entry.ownsPortAllocation = true;
        }
        this.spawnIntoEntry(entry);
      });
    }, decision.delayMs);
    entry.backoffTimer.unref();
  }

  public async start(spec: ManagedProcessSpec): Promise<ManagedProcessStatus> {
    if (this.shuttingDown) {
      throw new ConflictError('Process supervisor is shutting down.');
    }
    if (!Array.isArray(spec.command) || spec.command.length === 0 || !spec.command[0]?.trim()) {
      throw new ValidationError('Process command must be a non-empty argument array.');
    }
    if (spec.allowedCwdBase) {
      assertPathWithinBase(spec.allowedCwdBase, spec.cwd);
    }
    const resolvedCwd = path.resolve(spec.cwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new ValidationError(`Working directory '${resolvedCwd}' does not exist or is not a directory.`);
    }

    const slotKey = spec.processKey ?? spec.appId;
    return this.withAppLock(slotKey, async () => {
      const existing = this.entries.get(slotKey);
      if (existing && (existing.status === 'running' || existing.status === 'starting')) {
        if (
          existing.pid &&
          existing.processStartTime &&
          isSameProcess({ pid: existing.pid, startTime: existing.processStartTime }).alive
        ) {
          throw new ConflictError(
            `Application '${slotKey}' already has a running process (pid=${existing.pid}).`,
          );
        }
      }

      const host = spec.host ?? this.portAllocator.defaultHost;
      let internalPort: number | null = spec.port ?? null;
      let ownsPortAllocation = false;

      if (spec.allocatePort && internalPort === null) {
        const alloc = await this.portAllocator.allocate({
          applicationId: spec.appId,
          deploymentId: spec.deploymentId ?? null,
          purpose: spec.portPurpose ?? 'app',
          host,
        });
        internalPort = alloc.port;
        ownsPortAllocation = true;
      }

      if (existing) {
        if (existing.backoffTimer) {
          clearTimeout(existing.backoffTimer);
          existing.backoffTimer = null;
        }
        existing.healthMonitor?.stop();
        existing.logFileSink?.close();
      }

      const normalizedSpec: ManagedProcessSpec = {
        ...spec,
        command: [...spec.command],
        cwd: resolvedCwd,
      };
      const { logBuffer, logFileSink, appLogger } = this.createEntryLoggers(normalizedSpec);

      const record = this.processesRepo.create({
        applicationId: spec.appId,
        deploymentId: spec.deploymentId ?? null,
        command: JSON.stringify(normalizedSpec.command),
        internalPort,
        status: 'starting',
      });

      const entry: ManagedEntry = {
        appId: spec.appId,
        slotKey,
        processRecordId: record.id,
        spec: normalizedSpec,
        host,
        internalPort,
        ownsPortAllocation,
        pid: null,
        processStartTime: null,
        status: 'starting',
        startedAt: null,
        stoppedAt: null,
        exitCode: null,
        adopted: false,
        intentionalStop: false,
        child: null,
        healthMonitor: null,
        lastHealthCheck: null,
        restartTracker: new RestartTracker({
          policy: spec.restartPolicy ?? 'on_failure',
          maxRestarts: spec.maxRestarts ?? 5,
          ...(spec.backoffBaseDelayMs !== undefined
            ? { baseDelayMs: spec.backoffBaseDelayMs }
            : {}),
          ...(spec.backoffMaxDelayMs !== undefined ? { maxDelayMs: spec.backoffMaxDelayMs } : {}),
          ...(spec.stableUptimeMs !== undefined ? { stableUptimeMs: spec.stableUptimeMs } : {}),
        }),
        backoffTimer: null,
        logBuffer,
        logFileSink,
        appLogger,
        stdoutRemainder: '',
        stderrRemainder: '',
      };

      this.entries.set(slotKey, entry);

      try {
        this.spawnIntoEntry(entry);
      } catch (err) {
        entry.healthMonitor?.stop();
        entry.logFileSink?.close();
        this.processesRepo.markCrashed(entry.processRecordId, null);
        if (ownsPortAllocation && internalPort !== null) {
          this.portAllocator.release(internalPort);
        }
        this.entries.delete(slotKey);
        throw err;
      }

      return toPublicStatus(entry);
    });
  }

  /**
   * Atomically promotes a healthy running candidate process slot (`candidateKey`)
   * onto the live `appId` slot with zero restart, then gracefully stops the displaced
   * previous process and releases its old port allocation.
   */
  public async promoteCandidate(
    appId: string,
    candidateKey: string,
    options?: {
      gracefulTimeoutMs?: number;
      restartPolicy?: RestartPolicy;
      maxRestarts?: number;
    },
  ): Promise<{ active: ManagedProcessStatus; previousStopped: ManagedProcessStatus | null }> {
    if (appId === candidateKey) {
      throw new ValidationError('Candidate process key must differ from the active application slot.');
    }

    // Lock keys in deterministic sorted order to prevent deadlocks.
    const [firstKey, secondKey] = [appId, candidateKey].sort() as [string, string];
    return this.withAppLock(firstKey, () =>
      this.withAppLock(secondKey, async () => {
        const candidate = this.entries.get(candidateKey);
        if (!candidate) {
          throw new NotFoundError('ManagedProcess', candidateKey);
        }
        if (candidate.appId !== appId) {
          throw new ConflictError(
            `Candidate '${candidateKey}' belongs to '${candidate.appId}', not '${appId}'.`,
          );
        }
        if (
          !candidate.pid ||
          !candidate.processStartTime ||
          !isSameProcess({ pid: candidate.pid, startTime: candidate.processStartTime }).alive
        ) {
          throw new ConflictError(
            `Candidate '${candidateKey}' is no longer running and cannot be promoted.`,
          );
        }

        const previous = this.entries.get(appId) ?? null;

        // Swap entries so candidate becomes the active app slot with zero PID interruption.
        candidate.slotKey = appId;
        candidate.spec = {
          ...candidate.spec,
          processKey: appId,
          portPurpose: 'app',
          ...(options?.restartPolicy !== undefined
            ? { restartPolicy: options.restartPolicy }
            : {}),
          ...(options?.maxRestarts !== undefined ? { maxRestarts: options.maxRestarts } : {}),
        };
        if (options?.restartPolicy !== undefined || options?.maxRestarts !== undefined) {
          candidate.restartTracker = new RestartTracker({
            policy: candidate.spec.restartPolicy ?? 'on_failure',
            maxRestarts: candidate.spec.maxRestarts ?? 5,
            ...(candidate.spec.backoffBaseDelayMs !== undefined
              ? { baseDelayMs: candidate.spec.backoffBaseDelayMs }
              : {}),
            ...(candidate.spec.backoffMaxDelayMs !== undefined
              ? { maxDelayMs: candidate.spec.backoffMaxDelayMs }
              : {}),
            ...(candidate.spec.stableUptimeMs !== undefined
              ? { stableUptimeMs: candidate.spec.stableUptimeMs }
              : {}),
          });
          candidate.restartTracker.markStarted();
        }
        if (candidate.spec.deploymentId) {
          this.portAllocator.promoteCandidate(appId, candidate.spec.deploymentId);
        }
        this.entries.delete(candidateKey);
        this.entries.set(appId, candidate);

        let previousStopped: ManagedProcessStatus | null = null;
        if (previous) {
          previous.intentionalStop = true;
          if (previous.backoffTimer) {
            clearTimeout(previous.backoffTimer);
            previous.backoffTimer = null;
          }
          previous.healthMonitor?.stop();
          previous.healthMonitor = null;
          previous.status = 'stopping';
          this.processesRepo.updateStatus(previous.processRecordId, 'stopping');

          if (previous.pid && previous.processStartTime) {
            await terminateVerifiedProcess({
              pid: previous.pid,
              startTime: previous.processStartTime,
              gracefulTimeoutMs:
                options?.gracefulTimeoutMs ??
                previous.spec.gracefulTimeoutMs ??
                this.defaultGracefulTimeoutMs,
            });
          }

          previous.child = null;
          previous.status = 'stopped';
          previous.stoppedAt = new Date().toISOString();
          this.processesRepo.markStopped(previous.processRecordId, previous.exitCode);
          if (previous.ownsPortAllocation && previous.internalPort !== null) {
            this.portAllocator.release(previous.internalPort);
            previous.ownsPortAllocation = false;
          }
          previous.logFileSink?.close();
          previousStopped = toPublicStatus(previous);
        }

        this.emitProcessState(candidate);
        return {
          active: toPublicStatus(candidate),
          previousStopped,
        };
      }),
    );
  }

  public async stop(
    appId: string,
    options?: { gracefulTimeoutMs?: number },
  ): Promise<ManagedProcessStatus> {
    return this.withAppLock(appId, async () => {
      const entry = this.entries.get(appId);
      if (!entry) {
        throw new NotFoundError('ManagedProcess', appId);
      }

      entry.intentionalStop = true;
      if (entry.backoffTimer) {
        clearTimeout(entry.backoffTimer);
        entry.backoffTimer = null;
      }
      entry.healthMonitor?.stop();
      entry.healthMonitor = null;

      entry.status = 'stopping';
      this.processesRepo.updateStatus(entry.processRecordId, 'stopping');
      this.emitProcessState(entry);

      if (entry.pid && entry.processStartTime) {
        const result = await terminateVerifiedProcess({
          pid: entry.pid,
          startTime: entry.processStartTime,
          gracefulTimeoutMs:
            options?.gracefulTimeoutMs ??
            entry.spec.gracefulTimeoutMs ??
            this.defaultGracefulTimeoutMs,
        });
        if (result.identityMismatch) {
          this.logger.warn('Refused to signal PID due to identity mismatch.', {
            appId,
            pid: entry.pid,
          });
        } else if (result.forcedKill) {
          entry.appLogger.warn('Escalated stop from SIGTERM to SIGKILL after timeout.', {
            pid: entry.pid,
          });
        }
      }

      entry.child = null;
      entry.status = 'stopped';
      entry.stoppedAt = new Date().toISOString();
      this.processesRepo.markStopped(entry.processRecordId, entry.exitCode);

      if (entry.ownsPortAllocation && entry.internalPort !== null) {
        this.portAllocator.release(entry.internalPort);
        entry.ownsPortAllocation = false;
      }

      this.emitProcessState(entry);
      return toPublicStatus(entry);
    });
  }

  public async forceKill(appId: string): Promise<ManagedProcessStatus> {
    return this.stop(appId, { gracefulTimeoutMs: 0 });
  }

  public async restart(
    appId: string,
    options?: { gracefulTimeoutMs?: number; overrideSpec?: Partial<ManagedProcessSpec> },
  ): Promise<ManagedProcessStatus> {
    const existing = this.entries.get(appId);
    if (!existing) {
      throw new NotFoundError('ManagedProcess', appId);
    }
    const nextSpec: ManagedProcessSpec = {
      ...existing.spec,
      ...(options?.overrideSpec ?? {}),
      appId,
    };

    await this.stop(appId, options);
    return this.start(nextSpec);
  }

  public async recover(): Promise<RecoveryReport> {
    const activeRecords = this.processesRepo.listActive();
    const adopted: RecoveryReport['adopted'] = [];
    const staleMarked: RecoveryReport['staleMarked'] = [];
    const livePorts = new Set<number>();

    for (const record of activeRecords) {
      const slotKey = this.resolveSlotKey
        ? this.resolveSlotKey({
            applicationId: record.applicationId,
            deploymentId: record.deploymentId,
          })
        : record.applicationId;

      if (this.entries.has(slotKey)) {
        const current = this.entries.get(slotKey)!;
        if (current.internalPort !== null) livePorts.add(current.internalPort);
        continue;
      }

      if (!record.pid || !record.processStartTime) {
        this.processesRepo.markCrashed(record.id, null);
        staleMarked.push({
          appId: record.applicationId,
          processRecordId: record.id,
          reason: 'Missing PID or startTime identity.',
        });
        continue;
      }

      const check = isSameProcess({
        pid: record.pid,
        startTime: record.processStartTime,
      });

      if (!check.alive || !check.identityMatch || check.isZombie) {
        const reason = check.reason ?? 'Process is no longer running.';
        this.processesRepo.markCrashed(record.id, null);
        staleMarked.push({
          appId: record.applicationId,
          processRecordId: record.id,
          reason,
        });
        this.logger.info('recovery.stale_marked', {
          appId: record.applicationId,
          pid: record.pid,
          reason,
        });
        continue;
      }

      let parsedCommand: string[] = [];
      try {
        const raw = JSON.parse(record.command) as unknown;
        if (Array.isArray(raw)) {
          parsedCommand = raw.filter((v): v is string => typeof v === 'string');
        }
      } catch {
        parsedCommand = [record.command];
      }

      const spec: ManagedProcessSpec = {
        appId: record.applicationId,
        processKey: slotKey,
        deploymentId: record.deploymentId,
        command: parsedCommand,
        cwd: process.cwd(),
        ...(record.internalPort !== null ? { port: record.internalPort } : {}),
        healthCheck: { type: record.internalPort ? 'tcp' : 'process' },
      };
      const { logBuffer, logFileSink, appLogger } = this.createEntryLoggers(spec);
      appLogger.info(
        'Adopted running process after supervisor restart (previous stdout/stderr pipes cannot be re-attached).',
        { pid: record.pid },
      );

      const entry: ManagedEntry = {
        appId: record.applicationId,
        slotKey,
        processRecordId: record.id,
        spec,
        host: this.portAllocator.defaultHost,
        internalPort: record.internalPort,
        ownsPortAllocation: record.internalPort !== null,
        pid: record.pid,
        processStartTime: record.processStartTime,
        status: 'running',
        startedAt: record.startedAt,
        stoppedAt: null,
        exitCode: null,
        adopted: true,
        intentionalStop: false,
        child: null,
        healthMonitor: null,
        lastHealthCheck: null,
        restartTracker: new RestartTracker({ policy: 'on_failure', maxRestarts: 5 }),
        backoffTimer: null,
        logBuffer,
        logFileSink,
        appLogger,
        stdoutRemainder: '',
        stderrRemainder: '',
      };

      this.entries.set(slotKey, entry);
      if (record.internalPort !== null) livePorts.add(record.internalPort);
      this.startHealthMonitor(entry);

      adopted.push({
        appId: record.applicationId,
        pid: record.pid,
        internalPort: record.internalPort,
        processRecordId: record.id,
      });
      this.logger.info('recovery.adopted', {
        appId: record.applicationId,
        slotKey,
        pid: record.pid,
        internalPort: record.internalPort,
      });
    }

    const reconcilePurposes: ReadonlySet<'app' | 'candidate' | 'preview'> = this.resolveSlotKey
      ? new Set(['app', 'candidate', 'preview'])
      : new Set(['app', 'candidate']);
    const portsReleased = this.portAllocator.reconcileOrphanedPorts(
      livePorts,
      reconcilePurposes,
    );

    return { adopted, staleMarked, portsReleased };
  }

  public getStatus(appId: string): ManagedProcessStatus | null {
    const entry = this.entries.get(appId);
    return entry ? toPublicStatus(entry) : null;
  }

  public listStatuses(): ManagedProcessStatus[] {
    return [...this.entries.values()].map(toPublicStatus);
  }

  public getLogs(appId: string, limit = 200): LogEntry[] {
    const entry = this.entries.get(appId);
    if (!entry) {
      throw new NotFoundError('ManagedProcess', appId);
    }
    return entry.logBuffer.getAll().slice(-Math.min(Math.max(1, limit), 2_000));
  }

  public async shutdown(options?: { stopApps?: boolean }): Promise<void> {
    this.shuttingDown = true;
    const stopApps = options?.stopApps ?? true;

    for (const entry of this.entries.values()) {
      if (entry.backoffTimer) {
        clearTimeout(entry.backoffTimer);
        entry.backoffTimer = null;
      }
      entry.healthMonitor?.stop();
      entry.healthMonitor = null;
    }

    if (stopApps) {
      const appIds = [...this.entries.keys()];
      await Promise.all(
        appIds.map(async (appId) => {
          try {
            await this.stop(appId);
          } catch {
            // Best-effort cleanup during shutdown.
          }
        }),
      );
    }

    for (const entry of this.entries.values()) {
      entry.logFileSink?.close();
      entry.logFileSink = null;
    }
    this.entries.clear();
  }
}
