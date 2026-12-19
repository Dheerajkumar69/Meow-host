import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { parseCronExpression, validateTimezone } from '@meowdeploy/scheduler';
import {
  CapabilityError,
  NotFoundError,
  PaginationQuerySchema,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const JobSchema = z.object({
  id: z.string(),
  applicationId: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  cronExpression: z.string(),
  runAt: z.string().nullable(),
  timezone: z.string(),
  command: z.array(z.string()),
  timeoutMs: z.number(),
  maxRetries: z.number(),
  retryBackoffMs: z.number(),
  enabled: z.boolean(),
  overlapPolicy: z.enum(['skip', 'queue']),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  lastStatus: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ExecutionSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  status: z.enum(['running', 'succeeded', 'failed', 'timed_out', 'skipped']),
  attempt: z.number(),
  trigger: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number().nullable(),
  outputExcerpt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});

export function registerJobRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/jobs',
    {
      preHandler: [guards.requirePermission('jobs:read')],
      schema: {
        tags: ['jobs'],
        summary: 'List scheduled cron and one-off jobs',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          applicationId: z.string().min(1).max(128).optional(),
        }),
        response: {
          200: z.object({ items: z.array(JobSchema) }),
        },
      },
    },
    async (request) => ({
      items: ctx.dbContext.repos.jobs.list(
        request.query.applicationId ? { applicationId: request.query.applicationId } : {},
      ),
    }),
  );

  typed.get(
    '/api/v1/jobs/:id',
    {
      preHandler: [guards.requirePermission('jobs:read')],
      schema: {
        tags: ['jobs'],
        summary: 'Get a scheduled job by ID',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: { 200: z.object({ job: JobSchema }) },
      },
    },
    async (request) => {
      const job = ctx.dbContext.repos.jobs.findById(request.params.id);
      if (!job) throw new NotFoundError('Scheduled job', request.params.id);
      return { job };
    },
  );

  typed.post(
    '/api/v1/jobs',
    {
      preHandler: [guards.requirePermission('jobs:write'), guards.requireCsrf],
      schema: {
        tags: ['jobs'],
        summary: 'Create a cron or one-off scheduled job (arg-array, shell: false)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          applicationId: z.string().min(1).max(128).nullable().optional(),
          name: z.string().trim().min(1).max(100),
          description: z.string().trim().max(300).nullable().optional(),
          cronExpression: z.string().trim().max(128).optional(),
          runAt: z.string().trim().max(64).nullable().optional(),
          timezone: z.string().trim().min(1).max(64).default('UTC'),
          command: z.array(z.string().min(1).max(1024)).min(1).max(64),
          timeoutMs: z.number().int().min(1_000).max(3_600_000).default(300_000),
          maxRetries: z.number().int().min(0).max(5).default(0),
          retryBackoffMs: z.number().int().min(500).max(60_000).default(5_000),
          enabled: z.boolean().default(true),
          overlapPolicy: z.enum(['skip', 'queue']).default('skip'),
        }),
        response: { 201: z.object({ job: JobSchema }) },
      },
    },
    async (request, reply) => {
      const b = request.body;
      if (b.applicationId && !ctx.dbContext.repos.applications.findById(b.applicationId)) {
        throw new NotFoundError('Application', b.applicationId);
      }
      validateTimezone(b.timezone);

      let cronExpr = b.cronExpression?.trim() ?? '';
      let nextRunAt: string | null = null;
      if (b.runAt) {
        const dt = new Date(b.runAt);
        if (Number.isNaN(dt.getTime())) {
          throw new ValidationError(`Invalid runAt timestamp '${b.runAt}'.`);
        }
        cronExpr = cronExpr || '@once';
        nextRunAt = b.enabled ? dt.toISOString() : null;
      } else {
        if (!cronExpr) {
          throw new ValidationError('Provide either cronExpression or a one-off runAt timestamp.');
        }
        parseCronExpression(cronExpr);
        nextRunAt = ctx.scheduler
          ? ctx.scheduler.computeInitialNextRun({
              cronExpression: cronExpr,
              timezone: b.timezone,
              enabled: b.enabled,
            })
          : null;
      }

      const job = ctx.dbContext.repos.jobs.create({
        applicationId: b.applicationId ?? null,
        name: b.name,
        description: b.description ?? null,
        cronExpression: cronExpr,
        runAt: b.runAt ?? null,
        timezone: b.timezone,
        command: b.command,
        timeoutMs: b.timeoutMs,
        maxRetries: b.maxRetries,
        retryBackoffMs: b.retryBackoffMs,
        enabled: b.enabled,
        overlapPolicy: b.overlapPolicy,
        nextRunAt,
      });

      recordAudit(ctx, request, {
        action: 'job.created',
        resourceType: 'scheduled_job',
        resourceId: job.id,
        summary: `Created scheduled job '${job.name}' (${job.runAt ? 'one-off' : job.cronExpression}).`,
      });

      return reply.status(201).send({ job });
    },
  );

  typed.patch(
    '/api/v1/jobs/:id',
    {
      preHandler: [guards.requirePermission('jobs:write'), guards.requireCsrf],
      schema: {
        tags: ['jobs'],
        summary: 'Update a scheduled job',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          name: z.string().trim().min(1).max(100).optional(),
          description: z.string().trim().max(300).nullable().optional(),
          cronExpression: z.string().trim().min(1).max(128).optional(),
          runAt: z.string().trim().max(64).nullable().optional(),
          timezone: z.string().trim().min(1).max(64).optional(),
          command: z.array(z.string().min(1).max(1024)).min(1).max(64).optional(),
          timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
          maxRetries: z.number().int().min(0).max(5).optional(),
          retryBackoffMs: z.number().int().min(500).max(60_000).optional(),
          enabled: z.boolean().optional(),
          overlapPolicy: z.enum(['skip', 'queue']).optional(),
        }),
        response: { 200: z.object({ job: JobSchema }) },
      },
    },
    async (request) => {
      const existing = ctx.dbContext.repos.jobs.findById(request.params.id);
      if (!existing) throw new NotFoundError('Scheduled job', request.params.id);
      const b = request.body;
      const tz = b.timezone ?? existing.timezone;
      const runAt = b.runAt !== undefined ? b.runAt : existing.runAt;
      const cronExpression = b.cronExpression ?? existing.cronExpression;
      const enabled = b.enabled ?? existing.enabled;

      validateTimezone(tz);
      let nextRunAt = existing.nextRunAt;
      if (!enabled) {
        nextRunAt = null;
      } else if (
        b.cronExpression !== undefined ||
        b.runAt !== undefined ||
        b.timezone !== undefined ||
        b.enabled === true
      ) {
        if (runAt) {
          const dt = new Date(runAt);
          if (Number.isNaN(dt.getTime())) throw new ValidationError(`Invalid runAt '${runAt}'.`);
          nextRunAt = dt.toISOString();
        } else {
          parseCronExpression(cronExpression);
          nextRunAt = ctx.scheduler
            ? ctx.scheduler.computeInitialNextRun({ cronExpression, timezone: tz, enabled: true })
            : null;
        }
      }

      const job = ctx.dbContext.repos.jobs.update(existing.id, {
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.cronExpression !== undefined ? { cronExpression } : {}),
        ...(b.runAt !== undefined ? { runAt } : {}),
        ...(b.timezone !== undefined ? { timezone: tz } : {}),
        ...(b.command !== undefined ? { command: b.command } : {}),
        ...(b.timeoutMs !== undefined ? { timeoutMs: b.timeoutMs } : {}),
        ...(b.maxRetries !== undefined ? { maxRetries: b.maxRetries } : {}),
        ...(b.retryBackoffMs !== undefined ? { retryBackoffMs: b.retryBackoffMs } : {}),
        ...(b.enabled !== undefined ? { enabled } : {}),
        ...(b.overlapPolicy !== undefined ? { overlapPolicy: b.overlapPolicy } : {}),
        nextRunAt,
      });

      recordAudit(ctx, request, {
        action: 'job.updated',
        resourceType: 'scheduled_job',
        resourceId: job.id,
        summary: `Updated scheduled job '${job.name}'.`,
      });
      return { job };
    },
  );

  typed.delete(
    '/api/v1/jobs/:id',
    {
      preHandler: [guards.requirePermission('jobs:write'), guards.requireCsrf],
      schema: {
        tags: ['jobs'],
        summary: 'Delete a scheduled job',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      const existing = ctx.dbContext.repos.jobs.findById(request.params.id);
      if (!existing) throw new NotFoundError('Scheduled job', request.params.id);
      ctx.dbContext.repos.jobs.delete(existing.id);
      recordAudit(ctx, request, {
        action: 'job.deleted',
        resourceType: 'scheduled_job',
        resourceId: existing.id,
        summary: `Deleted scheduled job '${existing.name}'.`,
      });
      return { ok: true as const };
    },
  );

  typed.post(
    '/api/v1/jobs/:id/run',
    {
      preHandler: [guards.requirePermission('jobs:write'), guards.requireCsrf],
      schema: {
        tags: ['jobs'],
        summary: 'Manually trigger a scheduled job immediately',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: { 200: z.object({ execution: ExecutionSchema }) },
      },
    },
    async (request) => {
      const existing = ctx.dbContext.repos.jobs.findById(request.params.id);
      if (!existing) throw new NotFoundError('Scheduled job', request.params.id);
      if (!ctx.scheduler) {
        throw new CapabilityError('scheduler', 'Job scheduler is not configured on this server.');
      }
      const execution = await ctx.scheduler.runNow(existing.id);
      recordAudit(ctx, request, {
        action: 'job.manual_run',
        resourceType: 'scheduled_job',
        resourceId: existing.id,
        summary: `Manually ran job '${existing.name}' (status: ${execution.status}).`,
      });
      return { execution };
    },
  );

  typed.get(
    '/api/v1/jobs/:id/executions',
    {
      preHandler: [guards.requirePermission('jobs:read')],
      schema: {
        tags: ['jobs'],
        summary: 'List paginated execution history for a scheduled job',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: PaginationQuerySchema,
        response: {
          200: z.object({
            items: z.array(ExecutionSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.jobs.findById(request.params.id)) {
        throw new NotFoundError('Scheduled job', request.params.id);
      }
      const res = ctx.dbContext.repos.jobs.listExecutions(request.params.id, request.query);
      return { ...res, page: request.query.page, limit: request.query.limit };
    },
  );
}
