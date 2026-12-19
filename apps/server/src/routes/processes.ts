import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  detectStartupPersistence,
  type ManagedProcessStatus,
} from '@meowdeploy/process-manager';
import {
  CapabilityError,
  CapabilityStatusSchema,
  LogLevelSchema,
  NotFoundError,
  StartupModeSchema,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const ManagedProcessStatusSchema = z.object({
  appId: z.string(),
  processRecordId: z.string(),
  deploymentId: z.string().nullable(),
  pid: z.number().nullable(),
  processStartTime: z.string().nullable(),
  status: z.enum(['starting', 'running', 'stopping', 'stopped', 'crashed']),
  host: z.string(),
  internalPort: z.number().nullable(),
  restartCount: z.number(),
  healthy: z.boolean().nullable(),
  lastHealthCheck: z
    .object({
      healthy: z.boolean(),
      type: z.enum(['http', 'tcp', 'process', 'command']),
      statusCode: z.number().optional(),
      durationMs: z.number(),
      message: z.string(),
      checkedAt: z.string(),
    })
    .nullable(),
  startedAt: z.string().nullable(),
  stoppedAt: z.string().nullable(),
  exitCode: z.number().nullable(),
  adopted: z.boolean(),
  command: z.array(z.string()),
});

const StartupReportSchema = z.object({
  recommendedMode: StartupModeSchema,
  canSurviveSshDisconnect: z.boolean(),
  canSurviveDashboardRestart: z.boolean(),
  canRecoverAfterReboot: z.boolean(),
  lingerEnabled: z.boolean().nullable(),
  systemdUserAvailable: z.boolean(),
  systemdUserDirWritable: z.boolean(),
  crontabAvailable: z.boolean(),
  providerStartupConfigured: z.boolean(),
  adapters: z.array(
    z.object({
      mode: StartupModeSchema,
      status: CapabilityStatusSchema,
      details: z.string(),
      adminInstructions: z.string().optional(),
    }),
  ),
});

export function registerProcessRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/system/startup',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['system'],
        summary: 'Inspect host startup persistence capabilities (read-only)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: StartupReportSchema,
        },
      },
    },
    async () => {
      if (ctx.supervisor) {
        try {
          return await ctx.supervisor.getStartupCapabilities();
        } catch {
          // Fall back to direct read-only probe when supervisor is temporarily unreachable.
        }
      }
      return detectStartupPersistence();
    },
  );

  typed.get(
    '/api/v1/processes',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['processes'],
        summary: 'List live processes managed by the supervisor daemon',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ items: z.array(ManagedProcessStatusSchema) }),
        },
      },
    },
    async () => {
      if (!ctx.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Supervisor daemon is not connected to this API server.',
        );
      }
      return { items: await ctx.supervisor.listProcesses() };
    },
  );

  typed.get(
    '/api/v1/apps/:id/process',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['processes'],
        summary: 'Get live supervisor status and latest recorded process for an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            supervisorConnected: z.boolean(),
            live: ManagedProcessStatusSchema.nullable(),
            latestRecord: z
              .object({
                id: z.string(),
                applicationId: z.string(),
                deploymentId: z.string().nullable(),
                pid: z.number().nullable(),
                processStartTime: z.string().nullable(),
                command: z.string(),
                internalPort: z.number().nullable(),
                status: z.enum(['starting', 'running', 'stopping', 'stopped', 'crashed']),
                restartCount: z.number(),
                lastHealthStatus: z.string().nullable(),
                lastHealthAt: z.string().nullable(),
                startedAt: z.string().nullable(),
                stoppedAt: z.string().nullable(),
                exitCode: z.number().nullable(),
                updatedAt: z.string(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request) => {
      const appId = request.params.id;
      if (!ctx.dbContext.repos.applications.findById(appId)) {
        throw new NotFoundError('Application', appId);
      }
      const latestRecord = ctx.dbContext.repos.processes.findLatestByApplication(appId);
      if (!ctx.supervisor) {
        return { supervisorConnected: false, live: null, latestRecord };
      }
      try {
        const live = await ctx.supervisor.getProcessStatus(appId);
        return { supervisorConnected: true, live, latestRecord };
      } catch {
        return { supervisorConnected: false, live: null, latestRecord };
      }
    },
  );

  typed.post(
    '/api/v1/apps/:id/start',
    {
      preHandler: [guards.requirePermission('apps:control'), guards.requireCsrf],
      schema: {
        tags: ['processes'],
        summary: 'Start a stopped or crashed application process from its current release',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z
          .object({
            gracefulTimeoutMs: z.number().int().min(100).max(60_000).optional(),
          })
          .nullable()
          .optional(),
        response: {
          200: z.object({
            process: ManagedProcessStatusSchema.nullable(),
            deploymentId: z.string().optional(),
            state: z.string().optional(),
          }),
        },
      },
    },
    async (request) => {
      const appId = request.params.id;
      const application = ctx.dbContext.repos.applications.findById(appId);
      if (!application) {
        throw new NotFoundError('Application', appId);
      }
      if (application.type === 'static') {
        throw new ValidationError(
          'Static applications do not run a background process; they are served directly by ingress.',
        );
      }
      if (!ctx.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Supervisor daemon is not connected to this API server.',
        );
      }

      const current = await ctx.supervisor.getProcessStatus(appId);
      if (current && (current.status === 'running' || current.status === 'starting')) {
        return { process: current };
      }

      let proc: ManagedProcessStatus | null = null;
      if (current) {
        proc = await ctx.supervisor.restartProcess(appId, request.body?.gracefulTimeoutMs);
      } else {
        if (!application.currentReleaseId) {
          throw new ValidationError(
            `Application '${application.slug}' has no deployed release to start. Deploy it first.`,
          );
        }
        if (!ctx.deploymentExecutor) {
          throw new CapabilityError(
            'deployment_engine',
            'Deployment engine is not connected; cannot launch release process.',
          );
        }
        const deps = ctx.dbContext.repos.deployments.listByApplication(appId, { page: 1, limit: 50 });
        const target = deps.items.find(
          (d) => d.releaseId === application.currentReleaseId && (d.state === 'READY' || d.state === 'ROLLED_BACK'),
        );
        if (!target) {
          throw new ValidationError(
            `Current release '${application.currentReleaseId}' has no restorable deployment record.`,
          );
        }
        const launched = await ctx.deploymentExecutor.rollbackDeployment({
          deploymentId: target.id,
          triggeredBy: request.auth!.user.id,
        });
        recordAudit(ctx, request, {
          action: 'app.started',
          resourceType: 'application',
          resourceId: appId,
          summary: `Started application '${application.slug}' from release '${launched.releaseId}'.`,
        });
        return {
          process: null,
          deploymentId: launched.deploymentId,
          state: launched.state,
        };
      }

      if (ctx.syncIngressRoutes) {
        try {
          await ctx.syncIngressRoutes();
        } catch (err) {
          ctx.logger.warn('ingress.sync_after_start_failed', {
            appId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      recordAudit(ctx, request, {
        action: 'app.started',
        resourceType: 'application',
        resourceId: appId,
        summary: `Started application process '${appId}'.`,
      });
      return { process: proc };
    },
  );

  typed.post(
    '/api/v1/apps/:id/stop',
    {
      preHandler: [guards.requirePermission('apps:control'), guards.requireCsrf],
      schema: {
        tags: ['processes'],
        summary: 'Gracefully stop a running application process',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z
          .object({
            gracefulTimeoutMs: z.number().int().min(100).max(60_000).optional(),
          })
          .nullable()
          .optional(),
        response: {
          200: z.object({ process: ManagedProcessStatusSchema }),
        },
      },
    },
    async (request) => {
      const appId = request.params.id;
      if (!ctx.dbContext.repos.applications.findById(appId)) {
        throw new NotFoundError('Application', appId);
      }
      if (!ctx.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Supervisor daemon is not connected to this API server.',
        );
      }
      const proc = await ctx.supervisor.stopProcess(appId, request.body?.gracefulTimeoutMs);
      if (ctx.syncIngressRoutes) {
        try {
          await ctx.syncIngressRoutes();
        } catch (err) {
          ctx.logger.warn('ingress.sync_after_stop_failed', {
            appId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      recordAudit(ctx, request, {
        action: 'app.stopped',
        resourceType: 'application',
        resourceId: appId,
        summary: `Stopped application process '${appId}'.`,
      });
      return { process: proc };
    },
  );

  typed.post(
    '/api/v1/apps/:id/restart',
    {
      preHandler: [guards.requirePermission('apps:control'), guards.requireCsrf],
      schema: {
        tags: ['processes'],
        summary: 'Gracefully restart a managed application process',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z
          .object({
            gracefulTimeoutMs: z.number().int().min(100).max(60_000).optional(),
          })
          .nullable()
          .optional(),
        response: {
          200: z.object({ process: ManagedProcessStatusSchema }),
        },
      },
    },
    async (request) => {
      const appId = request.params.id;
      if (!ctx.dbContext.repos.applications.findById(appId)) {
        throw new NotFoundError('Application', appId);
      }
      if (!ctx.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Supervisor daemon is not connected to this API server.',
        );
      }
      const proc = await ctx.supervisor.restartProcess(appId, request.body?.gracefulTimeoutMs);
      if (ctx.syncIngressRoutes) {
        try {
          await ctx.syncIngressRoutes();
        } catch (err) {
          ctx.logger.warn('ingress.sync_after_restart_failed', {
            appId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      recordAudit(ctx, request, {
        action: 'app.restarted',
        resourceType: 'application',
        resourceId: appId,
        summary: `Restarted application process '${appId}'.`,
      });
      return { process: proc };
    },
  );

  typed.get(
    '/api/v1/apps/:id/process/logs',
    {
      preHandler: [guards.requirePermission('logs:read')],
      schema: {
        tags: ['processes'],
        summary: 'Read recent bounded redacted runtime logs from the supervisor',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(2_000).default(200),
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
          }),
        },
      },
    },
    async (request) => {
      const appId = request.params.id;
      if (!ctx.dbContext.repos.applications.findById(appId)) {
        throw new NotFoundError('Application', appId);
      }
      if (!ctx.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Supervisor daemon is not connected to this API server.',
        );
      }
      return { items: await ctx.supervisor.getProcessLogs(appId, request.query.limit) };
    },
  );
}
