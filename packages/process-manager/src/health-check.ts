import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import type { HealthCheckConfig } from '@meowdeploy/shared';
import { isSameProcess, signalProcess } from './process-identity.js';

const MAX_COMMAND_OUTPUT_BYTES = 4 * 1024;

export interface HealthCheckTarget {
  host?: string;
  port?: number | null;
  pid?: number | null;
  processStartTime?: string | null;
  command?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}

export interface HealthCheckResult {
  healthy: boolean;
  type: HealthCheckConfig['type'];
  statusCode?: number;
  durationMs: number;
  message: string;
  checkedAt: string;
}

function runHttpCheck(
  config: HealthCheckConfig,
  host: string,
  port: number,
  startedAt: number,
): Promise<HealthCheckResult> {
  return new Promise((resolve) => {
    const checkPath = config.path.startsWith('/') ? config.path : `/${config.path}`;
    let settled = false;

    const finish = (result: HealthCheckResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        hostname: host,
        port,
        path: checkPath,
        method: 'GET',
        timeout: config.timeoutMs,
        headers: {
          'user-agent': 'MeowDeploy-HealthCheck/1.0',
          connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        res.destroy();
        const ok = statusCode >= 200 && statusCode < 400;
        finish({
          healthy: ok,
          type: 'http',
          statusCode,
          durationMs: Date.now() - startedAt,
          message: ok
            ? `HTTP ${statusCode} from ${host}:${port}${checkPath}`
            : `Unhealthy HTTP ${statusCode} from ${host}:${port}${checkPath}`,
          checkedAt: new Date().toISOString(),
        });
      },
    );

    req.once('timeout', () => {
      req.destroy(new Error(`HTTP health check timed out after ${config.timeoutMs}ms`));
    });

    req.once('error', (err) => {
      finish({
        healthy: false,
        type: 'http',
        durationMs: Date.now() - startedAt,
        message: `HTTP check failed: ${err.message}`,
        checkedAt: new Date().toISOString(),
      });
    });

    req.end();
  });
}

function runTcpCheck(
  config: HealthCheckConfig,
  host: string,
  port: number,
  startedAt: number,
): Promise<HealthCheckResult> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const finish = (healthy: boolean, message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        healthy,
        type: 'tcp',
        durationMs: Date.now() - startedAt,
        message,
        checkedAt: new Date().toISOString(),
      });
    };

    socket.setTimeout(config.timeoutMs);
    socket.once('connect', () => finish(true, `TCP connection succeeded on ${host}:${port}`));
    socket.once('timeout', () => finish(false, `TCP check timed out after ${config.timeoutMs}ms`));
    socket.once('error', (err) => finish(false, `TCP check failed: ${err.message}`));
  });
}

function runCommandCheck(
  config: HealthCheckConfig,
  command: readonly string[],
  cwd: string | undefined,
  env: Readonly<Record<string, string>> | undefined,
  startedAt: number,
): Promise<HealthCheckResult> {
  return new Promise((resolve) => {
    const executable = command[0];
    if (!executable) {
      resolve({
        healthy: false,
        type: 'command',
        durationMs: Date.now() - startedAt,
        message: 'Health check command is empty.',
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    let settled = false;
    let outputBytes = 0;
    let output = '';
    let timedOut = false;

    const child = spawn(executable, command.slice(1), {
      shell: false,
      detached: true,
      ...(cwd ? { cwd } : {}),
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...(env ?? {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const appendOutput = (chunk: Buffer) => {
      if (outputBytes >= MAX_COMMAND_OUTPUT_BYTES) return;
      const remaining = MAX_COMMAND_OUTPUT_BYTES - outputBytes;
      const slice = chunk.subarray(0, remaining);
      output += slice.toString('utf8');
      outputBytes += slice.byteLength;
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    const finish = (healthy: boolean, message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        healthy,
        type: 'command',
        durationMs: Date.now() - startedAt,
        message,
        checkedAt: new Date().toISOString(),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        signalProcess(child.pid, 'SIGTERM', { processGroup: true });
        setTimeout(() => {
          if (child.pid) signalProcess(child.pid, 'SIGKILL', { processGroup: true });
        }, 500).unref();
      }
      finish(false, `Health check command timed out after ${config.timeoutMs}ms`);
    }, config.timeoutMs);
    timer.unref();

    child.once('error', (err) => {
      finish(false, `Health check command failed to start: ${err.message}`);
    });

    child.once('exit', (code, signal) => {
      if (timedOut) return;
      const detail = output.trim() ? `: ${output.trim().slice(0, 200)}` : '';
      if (code === 0) {
        finish(true, `Health check command exited 0${detail}`);
      } else {
        finish(
          false,
          `Health check command failed (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail}`,
        );
      }
    });
  });
}

export async function runHealthCheck(
  config: HealthCheckConfig,
  target: HealthCheckTarget,
): Promise<HealthCheckResult> {
  const startedAt = Date.now();
  const host = target.host ?? '127.0.0.1';

  if (config.type === 'process') {
    if (!target.pid || !target.processStartTime) {
      return {
        healthy: false,
        type: 'process',
        durationMs: Date.now() - startedAt,
        message: 'No tracked PID/startTime available for process health check.',
        checkedAt: new Date().toISOString(),
      };
    }
    const check = isSameProcess({ pid: target.pid, startTime: target.processStartTime });
    const healthy = check.alive && check.identityMatch && !check.isZombie;
    return {
      healthy,
      type: 'process',
      durationMs: Date.now() - startedAt,
      message: healthy ? `Process ${target.pid} is alive and verified.` : (check.reason ?? 'Process unhealthy.'),
      checkedAt: new Date().toISOString(),
    };
  }

  if (config.type === 'http') {
    if (!target.port) {
      return {
        healthy: false,
        type: 'http',
        durationMs: Date.now() - startedAt,
        message: 'No internal port assigned for HTTP health check.',
        checkedAt: new Date().toISOString(),
      };
    }
    return runHttpCheck(config, host, target.port, startedAt);
  }

  if (config.type === 'tcp') {
    if (!target.port) {
      return {
        healthy: false,
        type: 'tcp',
        durationMs: Date.now() - startedAt,
        message: 'No internal port assigned for TCP health check.',
        checkedAt: new Date().toISOString(),
      };
    }
    return runTcpCheck(config, host, target.port, startedAt);
  }

  if (!target.command || target.command.length === 0) {
    return {
      healthy: false,
      type: 'command',
      durationMs: Date.now() - startedAt,
      message: 'No command array provided for command health check.',
      checkedAt: new Date().toISOString(),
    };
  }

  return runCommandCheck(config, target.command, target.cwd, target.env, startedAt);
}

export interface HealthMonitorOptions {
  config: HealthCheckConfig;
  getTarget: () => HealthCheckTarget;
  startedAtMs?: number;
  onCheck?: (result: HealthCheckResult) => void;
  onTransition?: (healthy: boolean, result: HealthCheckResult) => void;
}

export class HealthMonitor {
  private readonly config: HealthCheckConfig;
  private readonly getTarget: () => HealthCheckTarget;
  private readonly startedAtMs: number;
  private readonly onCheck: ((result: HealthCheckResult) => void) | undefined;
  private readonly onTransition: ((healthy: boolean, result: HealthCheckResult) => void) | undefined;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = false;
  private consecutiveSuccesses = 0;
  private consecutiveFailures = 0;
  private currentState: boolean | null = null;

  constructor(options: HealthMonitorOptions) {
    this.config = options.config;
    this.getTarget = options.getTarget;
    this.startedAtMs = options.startedAtMs ?? Date.now();
    this.onCheck = options.onCheck;
    this.onTransition = options.onTransition;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.intervalMs);
    this.timer.unref();
    void this.tick();
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public get healthy(): boolean | null {
    return this.currentState;
  }

  public async tick(): Promise<HealthCheckResult | null> {
    if (!this.running || this.inFlight) return null;
    this.inFlight = true;
    try {
      const result = await runHealthCheck(this.config, this.getTarget());
      if (!this.running) return result;

      this.onCheck?.(result);

      if (result.healthy) {
        this.consecutiveSuccesses += 1;
        this.consecutiveFailures = 0;
        if (
          this.currentState !== true &&
          this.consecutiveSuccesses >= this.config.successThreshold
        ) {
          this.currentState = true;
          this.onTransition?.(true, result);
        }
      } else {
        this.consecutiveSuccesses = 0;
        const withinGracePeriod = Date.now() - this.startedAtMs < this.config.startupGracePeriodMs;
        if (withinGracePeriod && this.currentState === null) {
          // Do not prematurely declare unhealthy while inside startup grace window.
          return result;
        }
        this.consecutiveFailures += 1;
        if (
          this.currentState !== false &&
          this.consecutiveFailures >= this.config.failureThreshold
        ) {
          this.currentState = false;
          this.onTransition?.(false, result);
        }
      }

      return result;
    } finally {
      this.inFlight = false;
    }
  }
}
