import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { CapabilityError, CapabilityStatusSchema, NotFoundError } from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const ServiceSchema = z.object({
  id: z.string(),
  applicationId: z.string().nullable(),
  name: z.string(),
  engine: z.enum(['sqlite', 'postgres', 'redis', 'external']),
  mode: z.enum(['native_user_space', 'external', 'admin_provisioned']),
  status: z.enum(['stopped', 'starting', 'running', 'failed', 'unsupported']),
  dataDir: z.string().nullable(),
  internalPort: z.number().nullable(),
  hasConnectionUrl: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  version: z.string().nullable(),
  lastHealthStatus: z.string().nullable(),
  lastHealthAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export function registerServiceRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/services/adapters',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['services'],
        summary: 'Probe real host compatibility for user-space and external database services',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(
              z.object({
                engine: z.enum(['sqlite', 'postgres', 'redis', 'external']),
                nativeStatus: CapabilityStatusSchema,
                nativeMode: z.enum(['native_user_space', 'external', 'admin_provisioned']),
                binaryPath: z.string().nullable(),
                version: z.string().nullable(),
                supportsExternal: z.boolean(),
                details: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      if (!ctx.serviceManager) {
        throw new CapabilityError('services', 'Service manager is not configured.');
      }
      return { items: await ctx.serviceManager.probeAdapters() };
    },
  );

  typed.get(
    '/api/v1/services',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['services'],
        summary: 'List managed user-space and external services (secrets never returned)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          applicationId: z.string().min(1).max(128).optional(),
        }),
        response: { 200: z.object({ items: z.array(ServiceSchema) }) },
      },
    },
    async (request) => ({
      items: ctx.dbContext.repos.services.list(
        request.query.applicationId ? { applicationId: request.query.applicationId } : {},
      ),
    }),
  );

  typed.post(
    '/api/v1/services',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['services'],
        summary: 'Create a native SQLite service or store an encrypted external service connection',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          name: z.string().trim().min(1).max(64),
          engine: z.enum(['sqlite', 'postgres', 'redis', 'external']),
          mode: z.enum(['native_user_space', 'external', 'admin_provisioned']),
          applicationId: z.string().min(1).max(128).nullable().optional(),
          connectionUrl: z.string().trim().max(2048).nullable().optional(),
        }),
        response: { 201: z.object({ service: ServiceSchema }) },
      },
    },
    async (request, reply) => {
      if (!ctx.serviceManager) {
        throw new CapabilityError('services', 'Service manager is not configured.');
      }
      const service = await ctx.serviceManager.createService({
        name: request.body.name,
        engine: request.body.engine,
        mode: request.body.mode,
        applicationId: request.body.applicationId ?? null,
        connectionUrl: request.body.connectionUrl ?? null,
      });
      recordAudit(ctx, request, {
        action: 'service.created',
        resourceType: 'managed_service',
        resourceId: service.id,
        summary: `Created ${service.engine} (${service.mode}) service '${service.name}'.`,
        ...(request.body.connectionUrl ? { extraSecrets: [request.body.connectionUrl] } : {}),
      });
      return reply.status(201).send({ service });
    },
  );

  typed.post(
    '/api/v1/services/:id/health',
    {
      preHandler: [guards.requirePermission('apps:read'), guards.requireCsrf],
      schema: {
        tags: ['services'],
        summary: 'Run a real health check on a managed service',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            healthy: z.boolean(),
            status: z.string(),
            message: z.string(),
            checkedAt: z.string(),
            sizeBytes: z.number().optional(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.serviceManager) {
        throw new CapabilityError('services', 'Service manager is not configured.');
      }
      return ctx.serviceManager.checkHealth(request.params.id);
    },
  );

  typed.post(
    '/api/v1/services/:id/backup',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['services'],
        summary: 'Create a verified online snapshot backup of a native SQLite service',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            path: z.string(),
            sizeBytes: z.number(),
            sha256: z.string(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.serviceManager) {
        throw new CapabilityError('services', 'Service manager is not configured.');
      }
      const backup = await ctx.serviceManager.backupSqliteService(request.params.id);
      recordAudit(ctx, request, {
        action: 'service.backup_created',
        resourceType: 'managed_service',
        resourceId: request.params.id,
        summary: `Created verified SQLite backup (${backup.sizeBytes} bytes).`,
      });
      return backup;
    },
  );

  typed.delete(
    '/api/v1/services/:id',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['services'],
        summary: 'Remove a managed service record (deletes native data dir only when deleteData=true)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          deleteData: z.coerce.boolean().default(false),
        }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      if (!ctx.serviceManager) {
        throw new CapabilityError('services', 'Service manager is not configured.');
      }
      if (!ctx.dbContext.repos.services.findById(request.params.id)) {
        throw new NotFoundError('Managed service', request.params.id);
      }
      const svc = ctx.serviceManager.deleteService(request.params.id, request.query.deleteData);
      recordAudit(ctx, request, {
        action: 'service.deleted',
        resourceType: 'managed_service',
        resourceId: svc.id,
        summary: `Deleted service '${svc.name}' (deleteData=${request.query.deleteData}).`,
      });
      return { ok: true as const };
    },
  );
}
