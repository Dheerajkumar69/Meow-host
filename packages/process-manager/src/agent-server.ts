import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import type { Logger } from '@meowdeploy/logging';
import { constantTimeEqual } from '@meowdeploy/security';
import {
  AuthenticationError,
  ConflictError,
  PlatformError,
  ValidationError,
} from '@meowdeploy/shared';
import {
  IpcRequestSchema,
  ManagedProcessSpecSchema,
  MAX_IPC_FRAME_BYTES,
  type IpcResponse,
} from './ipc.js';
import { detectStartupPersistence } from './startup.js';
import type { ManagedProcessSpec, ProcessSupervisor } from './supervisor.js';

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

function probeSocketAlive(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(alive);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.once('timeout', () => finish(false));
  });
}

export interface AgentServerOptions {
  socketPath: string;
  token: string;
  supervisor: ProcessSupervisor;
  logger: Logger;
  onShutdownRequested?: (stopApps: boolean) => void | Promise<void>;
}

export class AgentServer {
  private readonly socketPath: string;
  private readonly token: string;
  private readonly supervisor: ProcessSupervisor;
  private readonly logger: Logger;
  private readonly onShutdownRequested: ((stopApps: boolean) => void | Promise<void>) | undefined;
  private readonly startedAt = new Date().toISOString();
  private server: net.Server | null = null;
  private closed = false;

  constructor(options: AgentServerOptions) {
    this.socketPath = path.resolve(options.socketPath);
    this.token = options.token;
    this.supervisor = options.supervisor;
    this.logger = options.logger.child('agent-server');
    this.onShutdownRequested = options.onShutdownRequested;
  }

  public async listen(): Promise<void> {
    const dir = path.dirname(this.socketPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    if (fs.existsSync(this.socketPath)) {
      const alive = await probeSocketAlive(this.socketPath);
      if (alive) {
        throw new ConflictError(
          `Another supervisor agent is already listening on '${this.socketPath}'.`,
        );
      }
      // Safe cleanup of stale Unix socket left behind by an unclean exit.
      fs.unlinkSync(this.socketPath);
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    // Restrict socket to owner UID only.
    fs.chmodSync(this.socketPath, 0o600);
    this.logger.info('agent.listening', { socketPath: this.socketPath });
  }

  private handleConnection(socket: net.Socket): void {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(30_000);

    socket.on('timeout', () => {
      socket.destroy();
    });

    socket.on('error', () => {
      socket.destroy();
    });

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_FRAME_BYTES && !buffer.includes('\n')) {
        const resp: IpcResponse = {
          id: 'unknown',
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'IPC request exceeds maximum allowed frame size.',
            statusCode: 413,
          },
        };
        socket.end(`${JSON.stringify(resp)}\n`);
        return;
      }

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf('\n');

        if (line.length === 0) continue;
        if (Buffer.byteLength(line, 'utf8') > MAX_IPC_FRAME_BYTES) {
          const resp: IpcResponse = {
            id: 'unknown',
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'IPC request exceeds maximum allowed frame size.',
              statusCode: 413,
            },
          };
          socket.write(`${JSON.stringify(resp)}\n`);
          continue;
        }

        void this.handleLine(line).then((resp) => {
          if (!socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify(resp)}\n`);
          }
        });
      }
    });
  }

  private async handleLine(line: string): Promise<IpcResponse> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      return {
        id: 'unknown',
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'IPC message must be valid JSON.',
          statusCode: 400,
        },
      };
    }

    const reqParsed = IpcRequestSchema.safeParse(parsedJson);
    if (!reqParsed.success) {
      return {
        id:
          typeof (parsedJson as { id?: unknown })?.id === 'string'
            ? (parsedJson as { id: string }).id.slice(0, 128)
            : 'unknown',
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid IPC request envelope.',
          statusCode: 400,
        },
      };
    }

    const req = reqParsed.data;
    try {
      if (!constantTimeEqual(req.token, this.token)) {
        throw new AuthenticationError('Invalid supervisor IPC token.');
      }

      const result = await this.dispatch(req.method, req.params ?? {});
      return { id: req.id, ok: true, result };
    } catch (err) {
      if (err instanceof PlatformError) {
        return {
          id: req.id,
          ok: false,
          error: {
            code: err.code,
            message: err.publicMessage,
            statusCode: err.statusCode,
          },
        };
      }
      this.logger.error('agent.dispatch_error', {
        method: req.method,
        message: err instanceof Error ? err.message : String(err),
      });
      return {
        id: req.id,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Supervisor encountered an internal error.',
          statusCode: 500,
        },
      };
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'ping':
        return {
          ok: true,
          pid: process.pid,
          uptimeSeconds: Math.floor(process.uptime()),
          startedAt: this.startedAt,
          managedCount: this.supervisor.listStatuses().length,
        };

      case 'start': {
        const parsed = ManagedProcessSpecSchema.safeParse(params);
        if (!parsed.success) {
          throw new ValidationError('Invalid process start specification.');
        }
        const cleaned = stripUndefined(parsed.data);
        if (cleaned.healthCheck) {
          cleaned.healthCheck = stripUndefined(
            cleaned.healthCheck as Record<string, unknown>,
          ) as ManagedProcessSpec['healthCheck'];
        }
        return this.supervisor.start(cleaned as ManagedProcessSpec);
      }

      case 'stop': {
        const schema = z.object({
          appId: z.string().min(1).max(160),
          gracefulTimeoutMs: z.number().int().min(0).max(60_000).optional(),
        });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid stop parameters.');
        return this.supervisor.stop(
          parsed.data.appId,
          parsed.data.gracefulTimeoutMs !== undefined
            ? { gracefulTimeoutMs: parsed.data.gracefulTimeoutMs }
            : undefined,
        );
      }

      case 'force_kill': {
        const schema = z.object({ appId: z.string().min(1).max(160) });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid force_kill parameters.');
        return this.supervisor.forceKill(parsed.data.appId);
      }

      case 'promote_candidate': {
        const schema = z.object({
          appId: z.string().min(1).max(128),
          candidateKey: z.string().min(1).max(160),
          gracefulTimeoutMs: z.number().int().min(0).max(60_000).optional(),
          restartPolicy: z.enum(['always', 'on_failure', 'never']).optional(),
          maxRestarts: z.number().int().min(0).max(100).optional(),
        });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid promote_candidate parameters.');
        return this.supervisor.promoteCandidate(parsed.data.appId, parsed.data.candidateKey, {
          ...(parsed.data.gracefulTimeoutMs !== undefined
            ? { gracefulTimeoutMs: parsed.data.gracefulTimeoutMs }
            : {}),
          ...(parsed.data.restartPolicy !== undefined
            ? { restartPolicy: parsed.data.restartPolicy }
            : {}),
          ...(parsed.data.maxRestarts !== undefined
            ? { maxRestarts: parsed.data.maxRestarts }
            : {}),
        });
      }

      case 'restart': {
        const schema = z.object({
          appId: z.string().min(1).max(128),
          gracefulTimeoutMs: z.number().int().min(0).max(60_000).optional(),
        });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid restart parameters.');
        return this.supervisor.restart(
          parsed.data.appId,
          parsed.data.gracefulTimeoutMs !== undefined
            ? { gracefulTimeoutMs: parsed.data.gracefulTimeoutMs }
            : undefined,
        );
      }

      case 'status': {
        const schema = z.object({ appId: z.string().min(1).max(160) });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid status parameters.');
        return { process: this.supervisor.getStatus(parsed.data.appId) };
      }

      case 'list':
        return { items: this.supervisor.listStatuses() };

      case 'logs': {
        const schema = z.object({
          appId: z.string().min(1).max(160),
          limit: z.number().int().min(1).max(2_000).default(200),
        });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid logs parameters.');
        return { items: this.supervisor.getLogs(parsed.data.appId, parsed.data.limit) };
      }

      case 'recover':
        return this.supervisor.recover();

      case 'startup_capabilities':
        return detectStartupPersistence();

      case 'shutdown': {
        const schema = z.object({ stopApps: z.boolean().default(false) });
        const parsed = schema.safeParse(params);
        if (!parsed.success) throw new ValidationError('Invalid shutdown parameters.');
        setImmediate(() => {
          void this.onShutdownRequested?.(parsed.data.stopApps);
        });
        return { ok: true, stopApps: parsed.data.stopApps };
      }

      default:
        throw new ValidationError(`Unsupported IPC method '${method}'.`);
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    try {
      if (fs.existsSync(this.socketPath)) {
        fs.unlinkSync(this.socketPath);
      }
    } catch {
      // Ignore unlink race during shutdown.
    }
  }
}
