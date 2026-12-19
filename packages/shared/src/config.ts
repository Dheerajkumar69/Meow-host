import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ValidationError } from './errors.js';

export const DEFAULT_PLATFORM_NAME = 'MeowDeploy';
export const DEFAULT_HOME_SUBDIR = '.local/share/meowdeploy';
export const MIN_UNPRIVILEGED_PORT = 1024;
export const MAX_PORT = 65535;

export const SecurityModeSchema = z.enum([
  'trusted_single_user',
  'pre_provisioned_isolated_workers',
]);
export type SecurityMode = z.infer<typeof SecurityModeSchema>;

export const StartupModeSchema = z.enum([
  'systemd_user',
  'provider_startup',
  'crontab',
  'manual',
]);
export type StartupMode = z.infer<typeof StartupModeSchema>;

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const IngressModeSchema = z.enum([
  'user_space',
  'existing_proxy',
  'external',
]);
export type IngressMode = z.infer<typeof IngressModeSchema>;

export const CookieSecureModeSchema = z.enum(['auto', 'always', 'never']);
export type CookieSecureMode = z.infer<typeof CookieSecureModeSchema>;

const UnprivilegedPortSchema = z
  .number()
  .int()
  .min(MIN_UNPRIVILEGED_PORT, `Port must be >= ${MIN_UNPRIVILEGED_PORT} (no privileged ports).`)
  .max(MAX_PORT, `Port must be <= ${MAX_PORT}.`);

const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((val) => !val.includes('\0'), 'Path must not contain null bytes.')
  .refine((val) => path.isAbsolute(val), 'Path must be absolute.');

export const PlatformConfigSchema = z
  .object({
    platformName: z.string().trim().min(1).max(64).default(DEFAULT_PLATFORM_NAME),
    homeDir: AbsolutePathSchema,
    logLevel: LogLevelSchema.default('info'),
    logBufferSize: z.number().int().min(100).max(50_000).default(2_000),
    logRetentionDays: z.number().int().min(1).max(365).default(14),
    server: z
      .object({
        host: z.string().trim().min(1).default('127.0.0.1'),
        port: UnprivilegedPortSchema.default(4100),
        sessionTtlHours: z.number().int().min(1).max(24 * 30).default(24 * 7),
        trustProxy: z.boolean().default(false),
        corsOrigins: z
          .array(z.string().trim().min(1))
          .default([])
          .refine(
            (origins) => !origins.includes('*'),
            'Wildcard CORS origin "*" is not allowed with authenticated requests.',
          ),
        cookieSecure: CookieSecureModeSchema.default('auto'),
        maxBodySizeBytes: z
          .number()
          .int()
          .min(1024)
          .max(50 * 1024 * 1024)
          .default(1_048_576),
        rateLimitMax: z.number().int().min(10).max(10_000).default(120),
        authRateLimitMax: z.number().int().min(3).max(500).default(10),
      })
      .prefault({}),
    ingress: z
      .object({
        mode: IngressModeSchema.default('user_space'),
        host: z.string().trim().min(1).default('127.0.0.1'),
        port: UnprivilegedPortSchema.default(8080),
        tlsPort: UnprivilegedPortSchema.nullable().default(null),
        maxBodySizeBytes: z
          .number()
          .int()
          .min(1024)
          .max(512 * 1024 * 1024)
          .default(10 * 1024 * 1024),
        trustUpstreamProxy: z.boolean().default(false),
        trustedProxyCidrs: z
          .array(z.string().trim().min(1))
          .default(['127.0.0.1/32', '::1/128']),
        requestTimeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
        rateLimitMaxPerMinute: z.number().int().min(10).max(100_000).default(600),
        externalProxyConfigPaths: z.array(AbsolutePathSchema).default([]),
        upstreamTlsTerminated: z.boolean().default(false),
      })
      .prefault({}),
    appPortRange: z
      .object({
        start: UnprivilegedPortSchema.default(31000),
        end: UnprivilegedPortSchema.default(31999),
      })
      .prefault({}),
    build: z
      .object({
        concurrency: z.number().int().min(1).max(16).default(1),
        defaultTimeoutMs: z
          .number()
          .int()
          .min(10_000)
          .max(60 * 60 * 1000)
          .default(15 * 60 * 1000),
        maxLogBytes: z
          .number()
          .int()
          .min(64 * 1024)
          .max(100 * 1024 * 1024)
          .default(10 * 1024 * 1024),
      })
      .prefault({}),
    deploymentRetentionCount: z.number().int().min(2).max(100).default(5),
    securityMode: SecurityModeSchema.default('trusted_single_user'),
    startupMode: StartupModeSchema.default('manual'),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.appPortRange.start >= cfg.appPortRange.end) {
      ctx.addIssue({
        code: 'custom',
        path: ['appPortRange'],
        message: 'appPortRange.start must be less than appPortRange.end.',
      });
    }
    if (cfg.server.port === cfg.ingress.port) {
      ctx.addIssue({
        code: 'custom',
        path: ['ingress', 'port'],
        message: 'ingress.port must differ from server.port.',
      });
    }
    if (cfg.server.port >= cfg.appPortRange.start && cfg.server.port <= cfg.appPortRange.end) {
      ctx.addIssue({
        code: 'custom',
        path: ['server', 'port'],
        message: 'server.port must not overlap appPortRange.',
      });
    }
    if (cfg.ingress.port >= cfg.appPortRange.start && cfg.ingress.port <= cfg.appPortRange.end) {
      ctx.addIssue({
        code: 'custom',
        path: ['ingress', 'port'],
        message: 'ingress.port must not overlap appPortRange.',
      });
    }
    if (cfg.ingress.tlsPort !== null) {
      if (cfg.ingress.tlsPort === cfg.server.port) {
        ctx.addIssue({
          code: 'custom',
          path: ['ingress', 'tlsPort'],
          message: 'ingress.tlsPort must differ from server.port.',
        });
      }
      if (cfg.ingress.tlsPort === cfg.ingress.port) {
        ctx.addIssue({
          code: 'custom',
          path: ['ingress', 'tlsPort'],
          message: 'ingress.tlsPort must differ from ingress.port.',
        });
      }
      if (
        cfg.ingress.tlsPort >= cfg.appPortRange.start &&
        cfg.ingress.tlsPort <= cfg.appPortRange.end
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['ingress', 'tlsPort'],
          message: 'ingress.tlsPort must not overlap appPortRange.',
        });
      }
    }
  });

export type PlatformConfig = z.infer<typeof PlatformConfigSchema>;

function parseOptionalInt(raw: string | undefined, varName: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== raw.trim()) {
    throw new ValidationError(`Environment variable '${varName}' must be an integer.`, {
      varName,
    });
  }
  return parsed;
}

export interface LoadConfigOptions {
  env?: Readonly<Record<string, string | undefined>>;
  overrides?: Partial<{
    platformName: string;
    homeDir: string;
    logLevel: LogLevel;
    logBufferSize: number;
    logRetentionDays: number;
    server: Partial<PlatformConfig['server']>;
    ingress: Partial<PlatformConfig['ingress']>;
    appPortRange: Partial<PlatformConfig['appPortRange']>;
    build: Partial<PlatformConfig['build']>;
    deploymentRetentionCount: number;
    securityMode: SecurityMode;
    startupMode: StartupMode;
  }>;
}

export function getDefaultHomeDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const userHome = env.HOME && env.HOME.trim() !== '' ? env.HOME.trim() : os.homedir();
  return path.resolve(userHome, DEFAULT_HOME_SUBDIR);
}

export function loadPlatformConfig(options: LoadConfigOptions = {}): PlatformConfig {
  const env = options.env ?? process.env;
  const ov = options.overrides ?? {};

  const homeDir = path.resolve(
    ov.homeDir ?? (env.MEOWDEPLOY_HOME?.trim() || getDefaultHomeDir(env)),
  );

  const serverPort = ov.server?.port ?? parseOptionalInt(env.MEOWDEPLOY_PORT, 'MEOWDEPLOY_PORT');
  const ingressPort =
    ov.ingress?.port ?? parseOptionalInt(env.MEOWDEPLOY_INGRESS_PORT, 'MEOWDEPLOY_INGRESS_PORT');
  const ingressTlsPort =
    ov.ingress?.tlsPort !== undefined
      ? ov.ingress.tlsPort
      : parseOptionalInt(env.MEOWDEPLOY_INGRESS_TLS_PORT, 'MEOWDEPLOY_INGRESS_TLS_PORT');
  const ingressTrustProxyFromEnv =
    env.MEOWDEPLOY_INGRESS_TRUST_PROXY === 'true'
      ? true
      : env.MEOWDEPLOY_INGRESS_TRUST_PROXY === 'false'
        ? false
        : undefined;
  const ingressTrustedProxiesFromEnv =
    env.MEOWDEPLOY_INGRESS_TRUSTED_PROXIES !== undefined &&
    env.MEOWDEPLOY_INGRESS_TRUSTED_PROXIES.trim() !== ''
      ? env.MEOWDEPLOY_INGRESS_TRUSTED_PROXIES.split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
  const ingressUpstreamTlsFromEnv =
    env.MEOWDEPLOY_INGRESS_UPSTREAM_TLS === 'true'
      ? true
      : env.MEOWDEPLOY_INGRESS_UPSTREAM_TLS === 'false'
        ? false
        : undefined;
  const appPortStart =
    ov.appPortRange?.start ??
    parseOptionalInt(env.MEOWDEPLOY_APP_PORT_START, 'MEOWDEPLOY_APP_PORT_START');
  const appPortEnd =
    ov.appPortRange?.end ??
    parseOptionalInt(env.MEOWDEPLOY_APP_PORT_END, 'MEOWDEPLOY_APP_PORT_END');
  const buildConcurrency =
    ov.build?.concurrency ??
    parseOptionalInt(env.MEOWDEPLOY_BUILD_CONCURRENCY, 'MEOWDEPLOY_BUILD_CONCURRENCY');
  const corsOriginsFromEnv =
    env.MEOWDEPLOY_CORS_ORIGINS !== undefined && env.MEOWDEPLOY_CORS_ORIGINS.trim() !== ''
      ? env.MEOWDEPLOY_CORS_ORIGINS.split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
  const trustProxyFromEnv =
    env.MEOWDEPLOY_TRUST_PROXY === 'true'
      ? true
      : env.MEOWDEPLOY_TRUST_PROXY === 'false'
        ? false
        : undefined;
  const cookieSecureFromEnv = env.MEOWDEPLOY_COOKIE_SECURE?.trim();

  const raw: Record<string, unknown> = {
    platformName: ov.platformName ?? env.MEOWDEPLOY_PLATFORM_NAME?.trim() ?? DEFAULT_PLATFORM_NAME,
    homeDir,
    logLevel: ov.logLevel ?? env.MEOWDEPLOY_LOG_LEVEL?.trim() ?? 'info',
    ...(ov.logBufferSize !== undefined ? { logBufferSize: ov.logBufferSize } : {}),
    ...(ov.logRetentionDays !== undefined ? { logRetentionDays: ov.logRetentionDays } : {}),
    server: {
      host: ov.server?.host ?? env.MEOWDEPLOY_HOST?.trim() ?? '127.0.0.1',
      ...(serverPort !== undefined ? { port: serverPort } : {}),
      ...(ov.server?.sessionTtlHours !== undefined
        ? { sessionTtlHours: ov.server.sessionTtlHours }
        : {}),
      ...(ov.server?.trustProxy !== undefined
        ? { trustProxy: ov.server.trustProxy }
        : trustProxyFromEnv !== undefined
          ? { trustProxy: trustProxyFromEnv }
          : {}),
      ...(ov.server?.corsOrigins !== undefined
        ? { corsOrigins: ov.server.corsOrigins }
        : corsOriginsFromEnv !== undefined
          ? { corsOrigins: corsOriginsFromEnv }
          : {}),
      ...(ov.server?.cookieSecure !== undefined
        ? { cookieSecure: ov.server.cookieSecure }
        : cookieSecureFromEnv
          ? { cookieSecure: cookieSecureFromEnv }
          : {}),
      ...(ov.server?.maxBodySizeBytes !== undefined
        ? { maxBodySizeBytes: ov.server.maxBodySizeBytes }
        : {}),
      ...(ov.server?.rateLimitMax !== undefined ? { rateLimitMax: ov.server.rateLimitMax } : {}),
      ...(ov.server?.authRateLimitMax !== undefined
        ? { authRateLimitMax: ov.server.authRateLimitMax }
        : {}),
    },
    ingress: {
      ...(ov.ingress?.mode !== undefined ? { mode: ov.ingress.mode } : {}),
      host: ov.ingress?.host ?? env.MEOWDEPLOY_INGRESS_HOST?.trim() ?? '127.0.0.1',
      ...(ingressPort !== undefined ? { port: ingressPort } : {}),
      ...(ingressTlsPort !== undefined ? { tlsPort: ingressTlsPort } : {}),
      ...(ov.ingress?.maxBodySizeBytes !== undefined
        ? { maxBodySizeBytes: ov.ingress.maxBodySizeBytes }
        : {}),
      ...(ov.ingress?.trustUpstreamProxy !== undefined
        ? { trustUpstreamProxy: ov.ingress.trustUpstreamProxy }
        : ingressTrustProxyFromEnv !== undefined
          ? { trustUpstreamProxy: ingressTrustProxyFromEnv }
          : {}),
      ...(ov.ingress?.trustedProxyCidrs !== undefined
        ? { trustedProxyCidrs: ov.ingress.trustedProxyCidrs }
        : ingressTrustedProxiesFromEnv !== undefined
          ? { trustedProxyCidrs: ingressTrustedProxiesFromEnv }
          : {}),
      ...(ov.ingress?.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: ov.ingress.requestTimeoutMs }
        : {}),
      ...(ov.ingress?.rateLimitMaxPerMinute !== undefined
        ? { rateLimitMaxPerMinute: ov.ingress.rateLimitMaxPerMinute }
        : {}),
      ...(ov.ingress?.externalProxyConfigPaths !== undefined
        ? { externalProxyConfigPaths: ov.ingress.externalProxyConfigPaths }
        : {}),
      ...(ov.ingress?.upstreamTlsTerminated !== undefined
        ? { upstreamTlsTerminated: ov.ingress.upstreamTlsTerminated }
        : ingressUpstreamTlsFromEnv !== undefined
          ? { upstreamTlsTerminated: ingressUpstreamTlsFromEnv }
          : {}),
    },
    appPortRange: {
      ...(appPortStart !== undefined ? { start: appPortStart } : {}),
      ...(appPortEnd !== undefined ? { end: appPortEnd } : {}),
    },
    build: {
      ...(buildConcurrency !== undefined ? { concurrency: buildConcurrency } : {}),
      ...(ov.build?.defaultTimeoutMs !== undefined
        ? { defaultTimeoutMs: ov.build.defaultTimeoutMs }
        : {}),
      ...(ov.build?.maxLogBytes !== undefined ? { maxLogBytes: ov.build.maxLogBytes } : {}),
    },
    ...(ov.deploymentRetentionCount !== undefined
      ? { deploymentRetentionCount: ov.deploymentRetentionCount }
      : {}),
    ...(ov.securityMode !== undefined ? { securityMode: ov.securityMode } : {}),
    ...(ov.startupMode !== undefined ? { startupMode: ov.startupMode } : {}),
  };

  const result = PlatformConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ValidationError('Invalid platform configuration.', {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  return result.data;
}
