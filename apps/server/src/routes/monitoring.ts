import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { NOTIFICATION_EVENT_TYPES, RESOURCE_LIMITS_DISCLOSURE } from '@meowdeploy/monitoring';
import { validateOutboundUrl } from '@meowdeploy/security';
import { CapabilityError, NotFoundError, ValidationError } from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const NotificationMetadataSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['webhook', 'discord', 'telegram', 'email']),
  events: z.array(z.string()),
  enabled: z.boolean(),
  cooldownSeconds: z.number(),
  lastSentAt: z.string().nullable(),
  lastStatus: z.string().nullable(),
  lastError: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const LimitsSchema = z.object({
  hardLimitsAvailable: z.literal(false),
  cgroupEnforcement: z.literal('UNSUPPORTED'),
  note: z.string(),
  activeProtections: z.array(z.string()),
});

const SwapSchema = z.object({
  totalBytes: z.number(),
  freeBytes: z.number(),
  usedBytes: z.number(),
  usedPercent: z.number(),
});

const MountDiskSchema = z.object({
  path: z.string(),
  device: z.string(),
  mountPoint: z.string(),
  fsType: z.string(),
  totalBytes: z.number(),
  freeBytes: z.number(),
  availableBytes: z.number(),
  usedBytes: z.number(),
  usedPercent: z.number(),
});

const NetworkSchema = z.object({
  rxBytes: z.number(),
  txBytes: z.number(),
  rxBytesPerSec: z.number().nullable(),
  txBytesPerSec: z.number().nullable(),
  interfaces: z.array(
    z.object({
      name: z.string(),
      rxBytes: z.number(),
      txBytes: z.number(),
    }),
  ),
});

const GpuSchema = z.object({
  index: z.number(),
  name: z.string(),
  utilizationPercent: z.number().nullable(),
  memoryUtilizationPercent: z.number().nullable(),
  memoryUsedBytes: z.number().nullable(),
  memoryTotalBytes: z.number().nullable(),
  memoryUsedPercent: z.number().nullable(),
  temperatureCelsius: z.number().nullable(),
  powerDrawWatts: z.number().nullable(),
  powerLimitWatts: z.number().nullable(),
  fanSpeedPercent: z.number().nullable(),
});

const HostSnapshotSchema = z.object({
  timestamp: z.string(),
  cpuPercent: z.number().nullable(),
  cpuCores: z.number(),
  cpuTempCelsius: z.number().nullable(),
  memoryTotalBytes: z.number(),
  memoryUsedBytes: z.number(),
  memoryAvailableBytes: z.number(),
  memoryUsedPercent: z.number(),
  swap: SwapSchema.nullable(),
  loadAverage: z.tuple([z.number(), z.number(), z.number()]),
  uptimeSeconds: z.number(),
  processCount: z.number(),
  disk: z
    .object({
      path: z.string(),
      totalBytes: z.number(),
      freeBytes: z.number(),
      availableBytes: z.number(),
      usedBytes: z.number(),
      usedPercent: z.number(),
    })
    .nullable(),
  disks: z.array(MountDiskSchema),
  network: NetworkSchema.nullable(),
  gpus: z.array(GpuSchema),
  platformMemoryRssBytes: z.number(),
});

const AppSnapshotSchema = z.object({
  applicationId: z.string(),
  timestamp: z.string(),
  pid: z.number().nullable(),
  status: z.string(),
  healthy: z.string().nullable(),
  cpuPercent: z.number().nullable(),
  memoryRssBytes: z.number().nullable(),
  threads: z.number().nullable(),
  uptimeSeconds: z.number().nullable(),
  restartCount: z.number(),
  logBytes: z.number(),
  lastDeployDurationMs: z.number().nullable(),
});

export function registerMonitoringRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/metrics/host',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['metrics'],
        summary: 'Current host /proc and disk metrics plus bounded rolling history',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            latest: HostSnapshotSchema,
            history: z.array(HostSnapshotSchema),
            limits: LimitsSchema,
          }),
        },
      },
    },
    async () => {
      if (!ctx.metricsCollector) {
        throw new CapabilityError('metrics', 'Metrics collector is not configured.');
      }
      return ctx.metricsCollector.getHostMetrics();
    },
  );

  typed.get(
    '/api/v1/metrics/apps/:id',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['metrics'],
        summary: 'Current per-application /proc metrics, log volume, and rolling history',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            latest: AppSnapshotSchema.nullable(),
            history: z.array(AppSnapshotSchema),
            limits: LimitsSchema,
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.id)) {
        throw new NotFoundError('Application', request.params.id);
      }
      if (!ctx.metricsCollector) {
        return {
          latest: null,
          history: [],
          limits: RESOURCE_LIMITS_DISCLOSURE,
        };
      }
      return ctx.metricsCollector.getAppMetrics(request.params.id);
    },
  );

  typed.get(
    '/api/v1/notifications',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['notifications'],
        summary: 'List notification providers (secrets are never returned)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            eventTypes: z.array(z.string()),
            items: z.array(NotificationMetadataSchema),
          }),
        },
      },
    },
    async () => ({
      eventTypes: [...NOTIFICATION_EVENT_TYPES],
      items: ctx.dbContext.repos.notifications.listMetadata(),
    }),
  );

  typed.post(
    '/api/v1/notifications',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['notifications'],
        summary: 'Create an encrypted notification provider (webhook, discord, telegram, email)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          name: z.string().trim().min(1).max(100),
          kind: z.enum(['webhook', 'discord', 'telegram', 'email']),
          events: z.array(z.string().min(1).max(64)).min(1).max(20),
          enabled: z.boolean().default(true),
          cooldownSeconds: z.number().int().min(0).max(86_400).default(300),
          config: z.record(z.string(), z.unknown()),
        }),
        response: { 201: z.object({ provider: NotificationMetadataSchema }) },
      },
    },
    async (request, reply) => {
      const b = request.body;
      const secrets: string[] = [];

      if (b.kind === 'webhook') {
        const url = typeof b.config.url === 'string' ? b.config.url : '';
        if (!url) throw new ValidationError('Webhook provider requires config.url.');
        await validateOutboundUrl(url, {
          allowedProtocols: ['https:', 'http:'],
          ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
        });
        if (typeof b.config.secret === 'string') secrets.push(b.config.secret);
      } else if (b.kind === 'discord') {
        const webhookUrl = typeof b.config.webhookUrl === 'string' ? b.config.webhookUrl : '';
        if (!webhookUrl) throw new ValidationError('Discord provider requires config.webhookUrl.');
        await validateOutboundUrl(webhookUrl, {
          allowedProtocols: ['https:'],
          ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
        });
        secrets.push(webhookUrl);
      } else if (b.kind === 'telegram') {
        const botToken = typeof b.config.botToken === 'string' ? b.config.botToken : '';
        const chatId = typeof b.config.chatId === 'string' ? b.config.chatId : '';
        if (!botToken || !chatId) {
          throw new ValidationError('Telegram provider requires config.botToken and config.chatId.');
        }
        secrets.push(botToken);
      }

      const provider = ctx.dbContext.repos.notifications.create({
        name: b.name,
        kind: b.kind,
        config: b.config,
        events: b.events,
        enabled: b.enabled,
        cooldownSeconds: b.cooldownSeconds,
        createdBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'notification.created',
        resourceType: 'notification_provider',
        resourceId: provider.id,
        summary: `Created ${provider.kind} notification provider '${provider.name}'.`,
        extraSecrets: secrets,
      });

      return reply.status(201).send({ provider });
    },
  );

  typed.patch(
    '/api/v1/notifications/:id',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['notifications'],
        summary: 'Update a notification provider',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          name: z.string().trim().min(1).max(100).optional(),
          events: z.array(z.string().min(1).max(64)).min(1).max(20).optional(),
          enabled: z.boolean().optional(),
          cooldownSeconds: z.number().int().min(0).max(86_400).optional(),
        }),
        response: { 200: z.object({ provider: NotificationMetadataSchema }) },
      },
    },
    async (request) => {
      const b = request.body;
      const provider = ctx.dbContext.repos.notifications.update(request.params.id, {
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.events !== undefined ? { events: b.events } : {}),
        ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
        ...(b.cooldownSeconds !== undefined ? { cooldownSeconds: b.cooldownSeconds } : {}),
      });
      return { provider };
    },
  );

  typed.delete(
    '/api/v1/notifications/:id',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['notifications'],
        summary: 'Delete a notification provider',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      ctx.dbContext.repos.notifications.delete(request.params.id);
      recordAudit(ctx, request, {
        action: 'notification.deleted',
        resourceType: 'notification_provider',
        resourceId: request.params.id,
        summary: `Deleted notification provider '${request.params.id}'.`,
      });
      return { ok: true as const };
    },
  );

  typed.post(
    '/api/v1/notifications/:id/test',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['notifications'],
        summary: 'Send a test alert to verify a notification provider',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            providerId: z.string(),
            providerName: z.string(),
            kind: z.string(),
            sent: z.boolean(),
            skippedReason: z.string().optional(),
            error: z.string().optional(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.notifications) {
        throw new CapabilityError('notifications', 'Notification dispatcher is not configured.');
      }
      return ctx.notifications.sendTest(request.params.id);
    },
  );
}
