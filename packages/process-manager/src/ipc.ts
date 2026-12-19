import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { generateOpaqueToken } from '@meowdeploy/security';
import { HealthCheckConfigSchema, RestartPolicySchema } from '@meowdeploy/shared';

export const MAX_IPC_FRAME_BYTES = 256 * 1024;
export const DEFAULT_AGENT_TOKEN_FILENAME = 'agent.token';

export const ManagedProcessSpecSchema = z.object({
  appId: z.string().min(1).max(128),
  processKey: z.string().min(1).max(160).optional(),
  deploymentId: z.string().min(1).max(128).nullable().optional(),
  command: z.array(z.string().min(1)).min(1).max(64),
  cwd: z.string().min(1).max(4096),
  allowedCwdBase: z.string().min(1).max(4096).optional(),
  env: z.record(z.string(), z.string()).optional(),
  secretValues: z.array(z.string()).max(200).optional(),
  host: z.string().min(1).max(128).optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  allocatePort: z.boolean().optional(),
  portPurpose: z.enum(['app', 'candidate', 'preview', 'service']).optional(),
  healthCheck: HealthCheckConfigSchema.partial().optional(),
  healthCheckCommand: z.array(z.string().min(1)).min(1).max(64).optional(),
  restartPolicy: RestartPolicySchema.optional(),
  maxRestarts: z.number().int().min(0).max(100).optional(),
  gracefulTimeoutMs: z.number().int().min(100).max(60_000).optional(),
  logFilePath: z.string().min(1).max(4096).optional(),
  logBufferSize: z.number().int().min(50).max(10_000).optional(),
  backoffBaseDelayMs: z.number().int().min(50).max(60_000).optional(),
  backoffMaxDelayMs: z.number().int().min(100).max(300_000).optional(),
  stableUptimeMs: z.number().int().min(1_000).max(3_600_000).optional(),
});

export const IPC_METHODS = [
  'ping',
  'start',
  'stop',
  'restart',
  'force_kill',
  'promote_candidate',
  'status',
  'list',
  'logs',
  'recover',
  'startup_capabilities',
  'shutdown',
] as const;

export const IpcMethodSchema = z.enum(IPC_METHODS);
export type IpcMethod = z.infer<typeof IpcMethodSchema>;

export const IpcRequestSchema = z.object({
  id: z.string().min(1).max(128),
  token: z.string().min(1).max(256),
  method: IpcMethodSchema,
  params: z.record(z.string(), z.unknown()).optional(),
});
export type IpcRequest = z.infer<typeof IpcRequestSchema>;

export interface IpcSuccessResponse<T = unknown> {
  id: string;
  ok: true;
  result: T;
}

export interface IpcErrorResponse {
  id: string;
  ok: false;
  error: {
    code: string;
    message: string;
    statusCode: number;
  };
}

export type IpcResponse<T = unknown> = IpcSuccessResponse<T> | IpcErrorResponse;

export function getAgentTokenPath(agentDir: string): string {
  return path.join(path.resolve(agentDir), DEFAULT_AGENT_TOKEN_FILENAME);
}

export function loadOrCreateAgentToken(tokenPath: string): string {
  const resolved = path.resolve(tokenPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    if ((stat.mode & 0o077) !== 0) {
      fs.chmodSync(resolved, 0o600);
    }
    const existing = fs.readFileSync(resolved, 'utf8').trim();
    if (existing.length >= 16) {
      return existing;
    }
  }

  const token = generateOpaqueToken(32);
  const tmpPath = path.join(dir, `.agent-token.tmp-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, `${token}\n`, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, resolved);
  fs.chmodSync(resolved, 0o600);
  return token;
}

export function readExistingAgentToken(tokenPath: string): string | null {
  const resolved = path.resolve(tokenPath);
  if (!fs.existsSync(resolved)) return null;
  const raw = fs.readFileSync(resolved, 'utf8').trim();
  return raw.length >= 16 ? raw : null;
}
