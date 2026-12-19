import crypto from 'node:crypto';
import net from 'node:net';
import type { LogEntry } from '@meowdeploy/logging';
import {
  CapabilityError,
  PlatformError,
  type ErrorCode,
} from '@meowdeploy/shared';
import { MAX_IPC_FRAME_BYTES, type IpcMethod, type IpcResponse } from './ipc.js';
import type { StartupPersistenceReport } from './startup.js';
import type {
  ManagedProcessSpec,
  ManagedProcessStatus,
  RecoveryReport,
} from './supervisor.js';

export interface AgentPingResponse {
  ok: boolean;
  pid: number;
  uptimeSeconds: number;
  startedAt: string;
  managedCount: number;
}

export interface AgentClientOptions {
  socketPath: string;
  token: string;
  timeoutMs?: number;
}

export class AgentClient {
  private readonly socketPath: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: AgentClientOptions) {
    this.socketPath = options.socketPath;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  public call<T = unknown>(
    method: IpcMethod,
    params?: Record<string, unknown>,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const id = crypto.randomUUID();
    const payload = JSON.stringify({
      id,
      token: this.token,
      method,
      ...(params ? { params } : {}),
    });

    if (Buffer.byteLength(payload, 'utf8') > MAX_IPC_FRAME_BYTES) {
      return Promise.reject(
        new PlatformError({
          code: 'VALIDATION_ERROR',
          statusCode: 413,
          publicMessage: 'IPC request exceeds maximum frame size.',
        }),
      );
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let buffer = '';
      const socket = net.createConnection({ path: this.socketPath });
      socket.setEncoding('utf8');

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn();
      };

      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new CapabilityError(
              'process_supervisor',
              `Supervisor IPC call '${method}' timed out after ${timeoutMs}ms.`,
            ),
          ),
        );
      }, timeoutMs);

      socket.once('error', (err) => {
        finish(() =>
          reject(
            new CapabilityError(
              'process_supervisor',
              `Unable to reach supervisor agent at '${this.socketPath}': ${err.message}`,
            ),
          ),
        );
      });

      socket.once('connect', () => {
        socket.write(`${payload}\n`);
      });

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const idx = buffer.indexOf('\n');
        if (idx === -1) return;
        const line = buffer.slice(0, idx).trim();
        let parsed: IpcResponse<T>;
        try {
          parsed = JSON.parse(line) as IpcResponse<T>;
        } catch {
          finish(() =>
            reject(
              new PlatformError({
                code: 'INTERNAL_ERROR',
                statusCode: 502,
                publicMessage: 'Supervisor returned malformed JSON response.',
              }),
            ),
          );
          return;
        }

        if (parsed.ok) {
          finish(() => resolve(parsed.result));
        } else {
          finish(() =>
            reject(
              new PlatformError({
                code: (parsed.error.code as ErrorCode) ?? 'INTERNAL_ERROR',
                statusCode: parsed.error.statusCode ?? 500,
                publicMessage: parsed.error.message,
              }),
            ),
          );
        }
      });

      socket.once('end', () => {
        if (!settled) {
          finish(() =>
            reject(
              new CapabilityError(
                'process_supervisor',
                'Supervisor closed IPC connection before responding.',
              ),
            ),
          );
        }
      });
    });
  }

  public ping(): Promise<AgentPingResponse> {
    return this.call<AgentPingResponse>('ping', undefined, 2_000);
  }

  public startProcess(spec: ManagedProcessSpec): Promise<ManagedProcessStatus> {
    return this.call<ManagedProcessStatus>('start', spec as unknown as Record<string, unknown>);
  }

  public stopProcess(appId: string, gracefulTimeoutMs?: number): Promise<ManagedProcessStatus> {
    return this.call<ManagedProcessStatus>('stop', {
      appId,
      ...(gracefulTimeoutMs !== undefined ? { gracefulTimeoutMs } : {}),
    });
  }

  public forceKillProcess(appId: string): Promise<ManagedProcessStatus> {
    return this.call<ManagedProcessStatus>('force_kill', { appId });
  }

  public promoteCandidate(
    appId: string,
    candidateKey: string,
    options?: {
      gracefulTimeoutMs?: number;
      restartPolicy?: 'always' | 'on_failure' | 'never';
      maxRestarts?: number;
    },
  ): Promise<{ active: ManagedProcessStatus; previousStopped: ManagedProcessStatus | null }> {
    return this.call<{ active: ManagedProcessStatus; previousStopped: ManagedProcessStatus | null }>(
      'promote_candidate',
      {
        appId,
        candidateKey,
        ...(options?.gracefulTimeoutMs !== undefined
          ? { gracefulTimeoutMs: options.gracefulTimeoutMs }
          : {}),
        ...(options?.restartPolicy !== undefined ? { restartPolicy: options.restartPolicy } : {}),
        ...(options?.maxRestarts !== undefined ? { maxRestarts: options.maxRestarts } : {}),
      },
    );
  }

  public restartProcess(appId: string, gracefulTimeoutMs?: number): Promise<ManagedProcessStatus> {
    return this.call<ManagedProcessStatus>('restart', {
      appId,
      ...(gracefulTimeoutMs !== undefined ? { gracefulTimeoutMs } : {}),
    });
  }

  public async getProcessStatus(appId: string): Promise<ManagedProcessStatus | null> {
    const res = await this.call<{ process: ManagedProcessStatus | null }>('status', { appId });
    return res.process;
  }

  public async listProcesses(): Promise<ManagedProcessStatus[]> {
    const res = await this.call<{ items: ManagedProcessStatus[] }>('list');
    return res.items;
  }

  public async getProcessLogs(appId: string, limit = 200): Promise<LogEntry[]> {
    const res = await this.call<{ items: LogEntry[] }>('logs', { appId, limit });
    return res.items;
  }

  public recover(): Promise<RecoveryReport> {
    return this.call<RecoveryReport>('recover');
  }

  public getStartupCapabilities(): Promise<StartupPersistenceReport> {
    return this.call<StartupPersistenceReport>('startup_capabilities');
  }

  public shutdown(stopApps = false): Promise<{ ok: boolean; stopApps: boolean }> {
    return this.call<{ ok: boolean; stopApps: boolean }>('shutdown', { stopApps });
  }
}
