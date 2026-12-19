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
    git: z
      .object({
        webhookMaxBodyBytes: z
          .number()
          .int()
          .min(16 * 1024)
          .max(5 * 1024 * 1024)
          .default(1_048_576),
        webhookRateLimitMaxPerMinute: z.number().int().min(5).max(600).default(60),
        webhookTimestampSkewSeconds: z.number().int().min(30).max(3600).default(300),
        defaultMaxActivePreviewsPerApp: z.number().int().min(1).max(50).default(5),
        closedPreviewRetentionHours: z.number().int().min(1).max(720).default(24),
      })
      .prefault({}),
    monitoring: z
      .object({
        sampleIntervalMs: z.number().int().min(2_000).max(300_000).default(15_000),
        historySize: z.number().int().min(10).max(1_440).default(120),
        diskAlertThresholdPercent: z.number().int().min(50).max(99).default(85),
        alertCooldownSeconds: z.number().int().min(30).max(86_400).default(3_600),
      })
      .prefault({}),
    scheduler: z
      .object({
        tickIntervalMs: z.number().int().min(1_000).max(60_000).default(10_000),
        maxConcurrentJobs: z.number().int().min(1).max(16).default(2),
        maxQueuedPerJob: z.number().int().min(1).max(20).default(3),
        executionRetentionCount: z.number().int().min(10).max(500).default(50),
      })
      .prefault({}),
    backup: z
      .object({
        retentionDatabaseCount: z.number().int().min(1).max(100).default(7),
        retentionVolumeCount: z.number().int().min(1).max(100).default(5),
        retentionFullCount: z.number().int().min(1).max(50).default(3),
        maxArchiveBytes: z
          .number()
          .int()
          .min(1024 * 1024)
          .max(50 * 1024 * 1024 * 1024)
          .default(2 * 1024 * 1024 * 1024),
        maxArchiveEntries: z.number().int().min(100).max(500_000).default(100_000),
        autoBackupIntervalHours: z.number().int().min(0).max(720).default(0),
      })
      .prefault({}),
    updates: z
      .object({
        manifestUrl: z.string().url().nullable().default(null),
        publicKeyPem: z.string().min(1).nullable().default(null),
        requireSignature: z.boolean().default(true),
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
    git: Partial<PlatformConfig['git']>;
    monitoring: Partial<PlatformConfig['monitoring']>;
    scheduler: Partial<PlatformConfig['scheduler']>;
    backup: Partial<PlatformConfig['backup']>;
    updates: Partial<PlatformConfig['updates']>;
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
  const webhookRateLimit =
    ov.git?.webhookRateLimitMaxPerMinute ??
    parseOptionalInt(env.MEOWDEPLOY_WEBHOOK_RATE_LIMIT, 'MEOWDEPLOY_WEBHOOK_RATE_LIMIT');
  const maxPreviewsPerApp =
    ov.git?.defaultMaxActivePreviewsPerApp ??
    parseOptionalInt(env.MEOWDEPLOY_MAX_PREVIEWS_PER_APP, 'MEOWDEPLOY_MAX_PREVIEWS_PER_APP');
  const closedPreviewRetentionHours =
    ov.git?.closedPreviewRetentionHours ??
    parseOptionalInt(
      env.MEOWDEPLOY_CLOSED_PREVIEW_RETENTION_HOURS,
      'MEOWDEPLOY_CLOSED_PREVIEW_RETENTION_HOURS',
    );
  const backupRetentionDb =
    ov.backup?.retentionDatabaseCount ??
    parseOptionalInt(env.MEOWDEPLOY_BACKUP_RETENTION_DB, 'MEOWDEPLOY_BACKUP_RETENTION_DB');
  const backupRetentionVolume =
    ov.backup?.retentionVolumeCount ??
    parseOptionalInt(env.MEOWDEPLOY_BACKUP_RETENTION_VOLUME, 'MEOWDEPLOY_BACKUP_RETENTION_VOLUME');
  const backupRetentionFull =
    ov.backup?.retentionFullCount ??
    parseOptionalInt(env.MEOWDEPLOY_BACKUP_RETENTION_FULL, 'MEOWDEPLOY_BACKUP_RETENTION_FULL');
  const autoBackupIntervalHours =
    ov.backup?.autoBackupIntervalHours ??
    parseOptionalInt(env.MEOWDEPLOY_AUTO_BACKUP_HOURS, 'MEOWDEPLOY_AUTO_BACKUP_HOURS');
  const updateManifestUrlFromEnv =
    env.MEOWDEPLOY_UPDATE_MANIFEST_URL && env.MEOWDEPLOY_UPDATE_MANIFEST_URL.trim() !== ''
      ? env.MEOWDEPLOY_UPDATE_MANIFEST_URL.trim()
      : undefined;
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
    git: {
      ...(ov.git?.webhookMaxBodyBytes !== undefined
        ? { webhookMaxBodyBytes: ov.git.webhookMaxBodyBytes }
        : {}),
      ...(webhookRateLimit !== undefined ? { webhookRateLimitMaxPerMinute: webhookRateLimit } : {}),
      ...(ov.git?.webhookTimestampSkewSeconds !== undefined
        ? { webhookTimestampSkewSeconds: ov.git.webhookTimestampSkewSeconds }
        : {}),
      ...(maxPreviewsPerApp !== undefined
        ? { defaultMaxActivePreviewsPerApp: maxPreviewsPerApp }
        : {}),
      ...(closedPreviewRetentionHours !== undefined
        ? { closedPreviewRetentionHours }
        : {}),
    },
    monitoring: {
      ...(ov.monitoring?.sampleIntervalMs !== undefined
        ? { sampleIntervalMs: ov.monitoring.sampleIntervalMs }
        : {}),
      ...(ov.monitoring?.historySize !== undefined
        ? { historySize: ov.monitoring.historySize }
        : {}),
      ...(ov.monitoring?.diskAlertThresholdPercent !== undefined
        ? { diskAlertThresholdPercent: ov.monitoring.diskAlertThresholdPercent }
        : {}),
      ...(ov.monitoring?.alertCooldownSeconds !== undefined
        ? { alertCooldownSeconds: ov.monitoring.alertCooldownSeconds }
        : {}),
    },
    scheduler: {
      ...(ov.scheduler?.tickIntervalMs !== undefined
        ? { tickIntervalMs: ov.scheduler.tickIntervalMs }
        : {}),
      ...(ov.scheduler?.maxConcurrentJobs !== undefined
        ? { maxConcurrentJobs: ov.scheduler.maxConcurrentJobs }
        : {}),
      ...(ov.scheduler?.maxQueuedPerJob !== undefined
        ? { maxQueuedPerJob: ov.scheduler.maxQueuedPerJob }
        : {}),
      ...(ov.scheduler?.executionRetentionCount !== undefined
        ? { executionRetentionCount: ov.scheduler.executionRetentionCount }
        : {}),
    },
    backup: {
      ...(backupRetentionDb !== undefined ? { retentionDatabaseCount: backupRetentionDb } : {}),
      ...(backupRetentionVolume !== undefined
        ? { retentionVolumeCount: backupRetentionVolume }
        : {}),
      ...(backupRetentionFull !== undefined ? { retentionFullCount: backupRetentionFull } : {}),
      ...(ov.backup?.maxArchiveBytes !== undefined
        ? { maxArchiveBytes: ov.backup.maxArchiveBytes }
        : {}),
      ...(ov.backup?.maxArchiveEntries !== undefined
        ? { maxArchiveEntries: ov.backup.maxArchiveEntries }
        : {}),
      ...(autoBackupIntervalHours !== undefined ? { autoBackupIntervalHours } : {}),
    },
    updates: {
      ...(ov.updates?.manifestUrl !== undefined
        ? { manifestUrl: ov.updates.manifestUrl }
        : updateManifestUrlFromEnv !== undefined
          ? { manifestUrl: updateManifestUrlFromEnv }
          : {}),
      ...(ov.updates?.publicKeyPem !== undefined
        ? { publicKeyPem: ov.updates.publicKeyPem }
        : {}),
      ...(ov.updates?.requireSignature !== undefined
        ? { requireSignature: ov.updates.requireSignature }
        : {}),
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
