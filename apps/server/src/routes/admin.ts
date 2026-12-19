import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  LogLevelSchema,
  PaginationQuerySchema,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const SETTING_KEY_PATTERN = /^[a-z][a-z0-9._-]{0,95}$/;
const FORBIDDEN_SETTING_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'encryption_key',
  'master_key',
]);

export function registerAdminRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/audit',
    {
      preHandler: [guards.requirePermission('audit:read')],
      schema: {
        tags: ['audit'],
        summary: 'List redacted audit log events (paginated, filterable)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: PaginationQuerySchema.extend({
          actorId: z.string().min(1).max(128).optional(),
          resourceType: z.string().min(1).max(64).optional(),
          action: z.string().min(1).max(100).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                actorId: z.string().nullable(),
                actorRole: z.string().nullable(),
                action: z.string(),
                resourceType: z.string(),
                resourceId: z.string().nullable(),
                summary: z.string(),
                metadata: z.record(z.string(), z.unknown()).nullable(),
                ipAddress: z.string().nullable(),
                createdAt: z.string(),
              }),
            ),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const result = ctx.dbContext.repos.auditLogs.list({
        page: request.query.page,
        limit: request.query.limit,
        ...(request.query.actorId ? { actorId: request.query.actorId } : {}),
        ...(request.query.resourceType ? { resourceType: request.query.resourceType } : {}),
        ...(request.query.action ? { action: request.query.action } : {}),
      });
      return { ...result, page: request.query.page, limit: request.query.limit };
    },
  );

  typed.get(
    '/api/v1/logs',
    {
      preHandler: [guards.requirePermission('logs:read')],
      schema: {
        tags: ['logs'],
        summary: 'Read recent bounded, redacted platform log entries',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          level: LogLevelSchema.optional(),
          component: z.string().min(1).max(100).optional(),
          search: z.string().min(1).max(200).optional(),
          limit: z.coerce.number().int().min(1).max(1000).default(200),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                timestamp: z.string(),
                level: LogLevelSchema,
                component: z.string(),
                message: z.string(),
                fields: z.record(z.string(), z.unknown()).optional(),
              }),
            ),
            bufferSize: z.number(),
            bufferCapacity: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const entries = ctx.logger.buffer.getAll({
        ...(request.query.level ? { level: request.query.level } : {}),
        ...(request.query.component ? { component: request.query.component } : {}),
        ...(request.query.search ? { search: request.query.search } : {}),
      });
      const sliced = entries.slice(-request.query.limit);
      return {
        items: sliced,
        bufferSize: ctx.logger.buffer.size,
        bufferCapacity: ctx.logger.buffer.maxCapacity,
      };
    },
  );

  typed.get(
    '/api/v1/settings',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['settings'],
        summary: 'List platform settings (encrypted values are always redacted)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(
              z.object({
                key: z.string(),
                isEncrypted: z.boolean(),
                updatedAt: z.string(),
                value: z.unknown().optional(),
                valueRedacted: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      const keys = ctx.dbContext.repos.settings.listKeys();
      const items = keys.map((entry) => {
        if (entry.isEncrypted) {
          return {
            key: entry.key,
            isEncrypted: true,
            updatedAt: entry.updatedAt,
            valueRedacted: true,
          };
        }
        return {
          key: entry.key,
          isEncrypted: false,
          updatedAt: entry.updatedAt,
          value: ctx.dbContext.repos.settings.get(entry.key),
          valueRedacted: false,
        };
      });
      return { items };
    },
  );

  typed.put(
    '/api/v1/settings/:key',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['settings'],
        summary: 'Set a platform setting (optionally encrypted at rest)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ key: z.string().min(1).max(96) }),
        body: z.object({
          value: z.unknown(),
          encrypted: z.boolean().default(false),
        }),
        response: {
          200: z.object({
            key: z.string(),
            isEncrypted: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const key = request.params.key;
      if (!SETTING_KEY_PATTERN.test(key) || FORBIDDEN_SETTING_KEYS.has(key)) {
        throw new ValidationError(`Invalid or reserved setting key '${key}'.`);
      }

      ctx.dbContext.repos.settings.set(key, request.body.value, {
        encrypted: request.body.encrypted,
        updatedBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'settings.updated',
        resourceType: 'setting',
        resourceId: key,
        summary: `Updated platform setting '${key}'.`,
        metadata: { key, encrypted: request.body.encrypted },
      });

      return { key, isEncrypted: request.body.encrypted };
    },
  );

  typed.delete(
    '/api/v1/settings/:key',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['settings'],
        summary: 'Delete a platform setting',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ key: z.string().min(1).max(96) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      ctx.dbContext.repos.settings.delete(request.params.key);
      recordAudit(ctx, request, {
        action: 'settings.deleted',
        resourceType: 'setting',
        resourceId: request.params.key,
        summary: `Deleted platform setting '${request.params.key}'.`,
      });
      return { ok: true as const };
    },
  );
}
