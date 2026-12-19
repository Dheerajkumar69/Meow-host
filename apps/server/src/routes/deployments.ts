import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  CapabilityError,
  DeploymentStateSchema,
  EnvEnvironmentSchema,
  NotFoundError,
  PaginationQuerySchema,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const DeploymentSchema = z.object({
  id: z.string(),
  applicationId: z.string(),
  releaseId: z.string(),
  environment: EnvEnvironmentSchema,
  state: DeploymentStateSchema,
  sourceType: z.enum(['git', 'archive', 'cli', 'rollback']),
  commitSha: z.string().nullable(),
  branch: z.string().nullable(),
  commitMessage: z.string().nullable(),
  authorName: z.string().nullable(),
  prNumber: z.number().nullable(),
  triggeredBy: z.string().nullable(),
  configSnapshot: z.record(z.string(), z.unknown()),
  internalPort: z.number().nullable(),
  healthCheckResult: z.record(z.string(), z.unknown()).nullable(),
  errorMessage: z.string().nullable(),
  exitCode: z.number().nullable(),
  rollbackFromDeploymentId: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export function registerDeploymentRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/deployments',
    {
      preHandler: [guards.requirePermission('deployments:read')],
      schema: {
        tags: ['deployments'],
        summary: 'List deployments (paginated, filterable)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: PaginationQuerySchema.extend({
          applicationId: z.string().min(1).max(128).optional(),
          state: DeploymentStateSchema.optional(),
        }),
        response: {
          200: z.object({
            items: z.array(DeploymentSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const result = ctx.dbContext.repos.deployments.listAll({
        page: request.query.page,
        limit: request.query.limit,
        ...(request.query.applicationId ? { applicationId: request.query.applicationId } : {}),
        ...(request.query.state ? { state: request.query.state } : {}),
      });
      return { ...result, page: request.query.page, limit: request.query.limit };
    },
  );

  typed.get(
    '/api/v1/apps/:appId/deployments',
    {
      preHandler: [guards.requirePermission('deployments:read')],
      schema: {
        tags: ['deployments'],
        summary: 'List deployments for an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ appId: z.string().min(1).max(128) }),
        querystring: PaginationQuerySchema,
        response: {
          200: z.object({
            items: z.array(DeploymentSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.appId)) {
        throw new NotFoundError('Application', request.params.appId);
      }
      const result = ctx.dbContext.repos.deployments.listByApplication(
        request.params.appId,
        request.query,
      );
      return { ...result, page: request.query.page, limit: request.query.limit };
    },
  );

  typed.get(
    '/api/v1/deployments/:id',
    {
      preHandler: [guards.requirePermission('deployments:read')],
      schema: {
        tags: ['deployments'],
        summary: 'Get deployment details',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ deployment: DeploymentSchema }),
        },
      },
    },
    async (request) => {
      const deployment = ctx.dbContext.repos.deployments.findById(request.params.id);
      if (!deployment) throw new NotFoundError('Deployment', request.params.id);
      return { deployment };
    },
  );

  typed.get(
    '/api/v1/deployments/:id/events',
    {
      preHandler: [guards.requirePermission('deployments:read')],
      schema: {
        tags: ['deployments'],
        summary: 'List state transition events for a deployment',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                deploymentId: z.string(),
                applicationId: z.string(),
                fromState: DeploymentStateSchema.nullable(),
                toState: DeploymentStateSchema,
                reason: z.string().nullable(),
                metadata: z.record(z.string(), z.unknown()).nullable(),
                createdAt: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.deployments.findById(request.params.id)) {
        throw new NotFoundError('Deployment', request.params.id);
      }
      return { items: ctx.dbContext.repos.deployments.getEvents(request.params.id) };
    },
  );

  typed.get(
    '/api/v1/deployments/:id/logs',
    {
      preHandler: [guards.requirePermission('logs:read')],
      schema: {
        tags: ['deployments'],
        summary: 'Fetch bounded redacted build logs for a deployment',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          afterSequence: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(2000).default(500),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                deploymentId: z.string(),
                sequence: z.number(),
                stream: z.enum(['stdout', 'stderr', 'system']),
                line: z.string(),
                createdAt: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.deployments.findById(request.params.id)) {
        throw new NotFoundError('Deployment', request.params.id);
      }
      return {
        items: ctx.dbContext.repos.buildLogs.list(request.params.id, request.query),
      };
    },
  );

  typed.post(
    '/api/v1/apps/:appId/deployments',
    {
      preHandler: [guards.requirePermission('deployments:create'), guards.requireCsrf],
      schema: {
        tags: ['deployments'],
        summary: 'Trigger a deployment (requires Part 6 deployment executor)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ appId: z.string().min(1).max(128) }),
        body: z.object({
          environment: EnvEnvironmentSchema.default('production'),
          branch: z.string().trim().min(1).max(256).optional(),
          commitSha: z.string().trim().regex(/^[a-f0-9]{7,64}$/i).optional(),
        }),
        response: {
          202: z.object({
            deploymentId: z.string(),
            releaseId: z.string(),
            state: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.appId)) {
        throw new NotFoundError('Application', request.params.appId);
      }
      if (!ctx.deploymentExecutor) {
        throw new CapabilityError(
          'deployment_engine',
          'Deployment execution engine is not configured in this build (scheduled Part 6).',
        );
      }

      const result = await ctx.deploymentExecutor.triggerDeployment({
        applicationId: request.params.appId,
        environment: request.body.environment,
        ...(request.body.branch ? { branch: request.body.branch } : {}),
        ...(request.body.commitSha ? { commitSha: request.body.commitSha } : {}),
        triggeredBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'deployment.triggered',
        resourceType: 'deployment',
        resourceId: result.deploymentId,
        summary: `Triggered deployment for application '${request.params.appId}'.`,
        metadata: { environment: request.body.environment },
      });

      return reply.status(202).send(result);
    },
  );

  typed.post(
    '/api/v1/deployments/:id/rollback',
    {
      preHandler: [guards.requirePermission('deployments:rollback'), guards.requireCsrf],
      schema: {
        tags: ['deployments'],
        summary: 'Roll back to a previous release (requires Part 6 deployment executor)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          202: z.object({
            deploymentId: z.string(),
            releaseId: z.string(),
            state: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const deployment = ctx.dbContext.repos.deployments.findById(request.params.id);
      if (!deployment) throw new NotFoundError('Deployment', request.params.id);
      if (!ctx.deploymentExecutor) {
        throw new CapabilityError(
          'deployment_engine',
          'Rollback execution engine is not configured in this build (scheduled Part 6).',
        );
      }

      const result = await ctx.deploymentExecutor.rollbackDeployment({
        deploymentId: deployment.id,
        triggeredBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'deployment.rollback_triggered',
        resourceType: 'deployment',
        resourceId: result.deploymentId,
        summary: `Triggered rollback to deployment '${deployment.id}'.`,
      });

      return reply.status(202).send(result);
    },
  );

  typed.post(
    '/api/v1/deployments/:id/cancel',
    {
      preHandler: [guards.requirePermission('deployments:cancel'), guards.requireCsrf],
      schema: {
        tags: ['deployments'],
        summary: 'Cancel a queued or running deployment',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ deploymentId: z.string(), state: z.string() }),
        },
      },
    },
    async (request) => {
      const deployment = ctx.dbContext.repos.deployments.findById(request.params.id);
      if (!deployment) throw new NotFoundError('Deployment', request.params.id);

      if (ctx.deploymentExecutor) {
        const result = await ctx.deploymentExecutor.cancelDeployment({
          deploymentId: deployment.id,
          triggeredBy: request.auth!.user.id,
        });
        recordAudit(ctx, request, {
          action: 'deployment.cancelled',
          resourceType: 'deployment',
          resourceId: deployment.id,
          summary: `Cancelled deployment '${deployment.id}'.`,
        });
        return result;
      }

      const updated = ctx.dbContext.repos.deployments.transitionState(deployment.id, 'CANCELLED', {
        reason: `Cancelled by ${request.auth!.user.email}`,
      });
      ctx.eventBus.emit('deployment.state_changed', {
        deploymentId: updated.id,
        appId: updated.applicationId,
        from: deployment.state,
        to: updated.state,
        reason: `Cancelled by ${request.auth!.user.email}`,
        timestamp: ctx.now().toISOString(),
      });

      recordAudit(ctx, request, {
        action: 'deployment.cancelled',
        resourceType: 'deployment',
        resourceId: updated.id,
        summary: `Cancelled deployment '${updated.id}'.`,
      });

      return { deploymentId: updated.id, state: updated.state };
    },
  );

  typed.get(
    '/api/v1/apps/:appId/releases',
    {
      preHandler: [guards.requirePermission('deployments:read')],
      schema: {
        tags: ['deployments'],
        summary: 'List immutable releases on disk merged with deployment history',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ appId: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                releaseId: z.string(),
                deploymentId: z.string().nullable(),
                isCurrent: z.boolean(),
                existsOnDisk: z.boolean(),
                canRollback: z.boolean(),
                state: z.string().nullable(),
                sourceType: z.string().nullable(),
                commitSha: z.string().nullable(),
                branch: z.string().nullable(),
                builtAt: z.string().nullable(),
                createdAt: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.appId)) {
        throw new NotFoundError('Application', request.params.appId);
      }
      if (!ctx.deploymentExecutor?.listReleases) {
        throw new CapabilityError(
          'deployment_engine',
          'Deployment release listing is not configured on this server instance.',
        );
      }
      return { items: ctx.deploymentExecutor.listReleases(request.params.appId) };
    },
  );

  typed.post(
    '/api/v1/deployments/:id/retry',
    {
      preHandler: [guards.requirePermission('deployments:create'), guards.requireCsrf],
      schema: {
        tags: ['deployments'],
        summary: 'Retry a failed or cancelled deployment',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          202: z.object({
            deploymentId: z.string(),
            releaseId: z.string(),
            state: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const deployment = ctx.dbContext.repos.deployments.findById(request.params.id);
      if (!deployment) throw new NotFoundError('Deployment', request.params.id);
      if (!ctx.deploymentExecutor?.retryDeployment) {
        throw new CapabilityError(
          'deployment_engine',
          'Deployment retry is not configured on this server instance.',
        );
      }

      const result = await ctx.deploymentExecutor.retryDeployment(
        deployment.id,
        request.auth!.user.id,
      );

      recordAudit(ctx, request, {
        action: 'deployment.retried',
        resourceType: 'deployment',
        resourceId: result.deploymentId,
        summary: `Retried deployment '${deployment.id}' as '${result.deploymentId}'.`,
      });

      return reply.status(202).send(result);
    },
  );
}
