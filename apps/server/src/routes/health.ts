import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { checkDatabaseIntegrity } from '@meowdeploy/database';
import { SERVER_VERSION, type ServerContext } from '../context.js';
import type { createAuthGuards } from '../plugins/auth.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/health',
    {
      schema: {
        tags: ['health'],
        summary: 'Minimal public liveness check',
        response: {
          200: z.object({
            status: z.literal('ok'),
            version: z.string(),
            timestamp: z.string(),
          }),
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      version: SERVER_VERSION,
      timestamp: ctx.now().toISOString(),
    }),
  );

  typed.get(
    '/api/v1/health/details',
    {
      preHandler: [guards.requireAuth],
      schema: {
        tags: ['health'],
        summary: 'Authenticated platform diagnostics and honest capability status',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            status: z.enum(['ok', 'degraded']),
            version: z.string(),
            platformName: z.string(),
            timestamp: z.string(),
            uptimeSeconds: z.number(),
            database: z.object({
              ok: z.boolean(),
              integrityErrors: z.array(z.string()),
              foreignKeyViolations: z.number(),
            }),
            runtime: z.object({
              nodeVersion: z.string(),
              platform: z.string(),
              arch: z.string(),
              rssBytes: z.number(),
              heapUsedBytes: z.number(),
              freeMemoryBytes: z.number(),
            }),
            modes: z.object({
              securityMode: z.string(),
              startupMode: z.string(),
              ingressMode: z.string(),
            }),
            capabilities: z.object({
              apiServer: z.literal('AVAILABLE'),
              database: z.literal('AVAILABLE'),
              authentication: z.literal('AVAILABLE'),
              processSupervisor: z.enum(['AVAILABLE', 'UNSUPPORTED']),
              runtimeManager: z.enum(['AVAILABLE', 'UNSUPPORTED']),
              buildCache: z.enum(['AVAILABLE', 'UNSUPPORTED']),
              deploymentEngine: z.enum(['AVAILABLE', 'UNSUPPORTED']),
              ingressProxy: z.enum(['AVAILABLE', 'UNSUPPORTED']),
              tlsListener: z.enum(['AVAILABLE', 'AVAILABLE_WITH_CONFIGURATION', 'UNSUPPORTED']),
              privilegedPorts: z.literal('BLOCKED_BY_ADMIN_PERMISSIONS'),
              multiTenantIsolation: z.enum([
                'UNSUPPORTED',
                'AVAILABLE_WITH_CONFIGURATION',
              ]),
              backups: z.enum(['AVAILABLE', 'UNSUPPORTED']),
              updater: z.enum(['AVAILABLE', 'AVAILABLE_WITH_CONFIGURATION', 'UNSUPPORTED']),
            }),
            counts: z.object({
              users: z.number(),
              projects: z.number(),
              applications: z.number(),
              domains: z.number(),
            }),
          }),
        },
      },
    },
    async () => {
      const integrity = checkDatabaseIntegrity(ctx.dbContext.db);
      const mem = process.memoryUsage();
      let supervisorAvailable = false;
      if (ctx.supervisor) {
        try {
          const ping = await ctx.supervisor.ping();
          supervisorAvailable = ping.ok;
        } catch {
          supervisorAvailable = false;
        }
      }
      return {
        status: integrity.ok ? ('ok' as const) : ('degraded' as const),
        version: SERVER_VERSION,
        platformName: ctx.config.platformName,
        timestamp: ctx.now().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        database: {
          ok: integrity.ok,
          integrityErrors: integrity.integrityErrors,
          foreignKeyViolations: integrity.foreignKeyViolations.length,
        },
        runtime: {
          nodeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          freeMemoryBytes: os.freemem(),
        },
        modes: {
          securityMode: ctx.config.securityMode,
          startupMode: ctx.config.startupMode,
          ingressMode: ctx.config.ingress.mode,
        },
        capabilities: {
          apiServer: 'AVAILABLE' as const,
          database: 'AVAILABLE' as const,
          authentication: 'AVAILABLE' as const,
          processSupervisor: supervisorAvailable
            ? ('AVAILABLE' as const)
            : ('UNSUPPORTED' as const),
          runtimeManager: ctx.runtimeManager
            ? ('AVAILABLE' as const)
            : ('UNSUPPORTED' as const),
          buildCache: ctx.buildCache
            ? ('AVAILABLE' as const)
            : ('UNSUPPORTED' as const),
          deploymentEngine: ctx.deploymentExecutor
            ? ('AVAILABLE' as const)
            : ('UNSUPPORTED' as const),
          ingressProxy: ctx.ingressManager?.getStatus().httpBound
            ? ('AVAILABLE' as const)
            : ('UNSUPPORTED' as const),
          tlsListener: ctx.ingressManager?.getStatus().tlsBound
            ? ('AVAILABLE' as const)
            : ctx.certificateManager
              ? ('AVAILABLE_WITH_CONFIGURATION' as const)
              : ('UNSUPPORTED' as const),
          privilegedPorts: 'BLOCKED_BY_ADMIN_PERMISSIONS' as const,
          multiTenantIsolation:
            ctx.config.securityMode === 'pre_provisioned_isolated_workers'
              ? ('AVAILABLE_WITH_CONFIGURATION' as const)
              : ('UNSUPPORTED' as const),
          backups: ctx.backupService
            ? ('AVAILABLE' as const)
            : ('UNSUPPORTED' as const),
          updater: ctx.updateManager
            ? ctx.updateManager.getVersionInfo().installLayout === 'versioned_release'
              ? ('AVAILABLE' as const)
              : ('AVAILABLE_WITH_CONFIGURATION' as const)
            : ('UNSUPPORTED' as const),
        },
        counts: {
          users: ctx.dbContext.repos.users.count(),
          projects: ctx.dbContext.repos.projects.list({ page: 1, limit: 1 }).total,
          applications: ctx.dbContext.repos.applications.list({ page: 1, limit: 1 }).total,
          domains: ctx.dbContext.repos.domains.listAll().length,
        },
      };
    },
  );
}
