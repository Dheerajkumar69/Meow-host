import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction } from '@meowdeploy/database';
import {
  EnvEnvironmentSchema,
  EnvScopeSchema,
  EnvVarInputSchema,
  HealthCheckConfigSchema,
  NotFoundError,
  PaginationQuerySchema,
  PathSecurityError,
  RestartPolicySchema,
  SafeIdentifierSchema,
  SecurityModeSchema,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

export const ApplicationSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  slug: z.string(),
  name: z.string(),
  type: z.enum(['static', 'server', 'worker']),
  securityMode: SecurityModeSchema,
  rootDirectory: z.string(),
  installCommand: z.string().nullable(),
  buildCommand: z.string().nullable(),
  startCommand: z.string().nullable(),
  outputDirectory: z.string().nullable(),
  runtimeId: z.string().nullable(),
  packageManager: z.string().nullable(),
  healthCheck: HealthCheckConfigSchema,
  restartPolicy: RestartPolicySchema,
  maxRestarts: z.number(),
  currentReleaseId: z.string().nullable(),
  activeDeploymentId: z.string().nullable(),
  status: z.enum(['idle', 'deploying', 'running', 'stopped', 'degraded', 'failed']),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const EnvVarMetadataSchema = z.object({
  id: z.string(),
  applicationId: z.string(),
  environment: EnvEnvironmentSchema,
  scope: EnvScopeSchema,
  key: z.string(),
  isSecret: z.boolean(),
  version: z.number(),
  updatedBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean as Partial<T>;
}

function validateRelativeSubdir(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '.') return '.';
  if (trimmed.includes('\0') || path.isAbsolute(trimmed)) {
    throw new PathSecurityError(`${label} must be a relative path without null bytes.`);
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new PathSecurityError(`${label} must not escape the repository root.`);
  }
  return normalized;
}

export function registerAppRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/apps',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['apps'],
        summary: 'List applications (optionally filtered by projectId)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: PaginationQuerySchema.extend({
          projectId: z.string().min(1).max(128).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(ApplicationSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const result = ctx.dbContext.repos.applications.list({
        page: request.query.page,
        limit: request.query.limit,
        ...(request.query.projectId ? { projectId: request.query.projectId } : {}),
      });
      return { ...result, page: request.query.page, limit: request.query.limit };
    },
  );

  typed.get(
    '/api/v1/apps/:id',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['apps'],
        summary: 'Get an application by ID',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ application: ApplicationSchema }),
        },
      },
    },
    async (request) => {
      const application = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!application) throw new NotFoundError('Application', request.params.id);
      return { application };
    },
  );

  typed.post(
    '/api/v1/apps',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['apps'],
        summary: 'Create a new application inside a project',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          projectId: z.string().min(1).max(128),
          slug: SafeIdentifierSchema,
          name: z.string().trim().min(1).max(120),
          type: z.enum(['static', 'server', 'worker']).default('server'),
          rootDirectory: z.string().max(256).default('.'),
          installCommand: z.string().max(512).nullable().optional(),
          buildCommand: z.string().max(512).nullable().optional(),
          startCommand: z.string().max(512).nullable().optional(),
          outputDirectory: z.string().max(256).nullable().optional(),
          runtimeId: z.string().max(64).nullable().optional(),
          packageManager: z.string().max(32).nullable().optional(),
          healthCheck: HealthCheckConfigSchema.partial().optional(),
          restartPolicy: RestartPolicySchema.default('on_failure'),
          maxRestarts: z.number().int().min(0).max(50).default(5),
        }),
        response: {
          201: z.object({ application: ApplicationSchema }),
        },
      },
    },
    async (request, reply) => {
      const body = request.body;
      const project = ctx.dbContext.repos.projects.findById(body.projectId);
      if (!project) throw new NotFoundError('Project', body.projectId);

      const safeRoot = validateRelativeSubdir(body.rootDirectory, 'rootDirectory');
      const safeOutput =
        body.outputDirectory !== undefined && body.outputDirectory !== null
          ? validateRelativeSubdir(body.outputDirectory, 'outputDirectory')
          : null;

      const application = ctx.dbContext.repos.applications.create({
        projectId: body.projectId,
        slug: body.slug,
        name: body.name,
        type: body.type,
        securityMode: ctx.config.securityMode,
        rootDirectory: safeRoot,
        installCommand: body.installCommand ?? null,
        buildCommand: body.buildCommand ?? null,
        startCommand: body.startCommand ?? null,
        outputDirectory: safeOutput,
        runtimeId: body.runtimeId ?? null,
        packageManager: body.packageManager ?? null,
        ...(body.healthCheck
          ? { healthCheck: stripUndefined(body.healthCheck) as Partial<z.infer<typeof HealthCheckConfigSchema>> }
          : {}),
        restartPolicy: body.restartPolicy,
        maxRestarts: body.maxRestarts,
      });

      recordAudit(ctx, request, {
        action: 'app.created',
        resourceType: 'application',
        resourceId: application.id,
        summary: `Created application '${application.slug}' in project '${project.slug}'.`,
        metadata: { projectId: project.id, type: application.type },
      });

      return reply.status(201).send({ application });
    },
  );

  typed.patch(
    '/api/v1/apps/:id',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['apps'],
        summary: 'Update application configuration',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          rootDirectory: z.string().max(256).optional(),
          installCommand: z.string().max(512).nullable().optional(),
          buildCommand: z.string().max(512).nullable().optional(),
          startCommand: z.string().max(512).nullable().optional(),
          outputDirectory: z.string().max(256).nullable().optional(),
          runtimeId: z.string().max(64).nullable().optional(),
          packageManager: z.string().max(32).nullable().optional(),
          healthCheck: HealthCheckConfigSchema.partial().optional(),
          restartPolicy: RestartPolicySchema.optional(),
          maxRestarts: z.number().int().min(0).max(50).optional(),
        }),
        response: {
          200: z.object({ application: ApplicationSchema }),
        },
      },
    },
    async (request) => {
      const patch = request.body;
      const safeRoot =
        patch.rootDirectory !== undefined
          ? validateRelativeSubdir(patch.rootDirectory, 'rootDirectory')
          : undefined;
      const safeOutput =
        patch.outputDirectory !== undefined
          ? patch.outputDirectory === null
            ? null
            : validateRelativeSubdir(patch.outputDirectory, 'outputDirectory')
          : undefined;

      const application = ctx.dbContext.repos.applications.update(request.params.id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(safeRoot !== undefined ? { rootDirectory: safeRoot } : {}),
        ...(patch.installCommand !== undefined ? { installCommand: patch.installCommand } : {}),
        ...(patch.buildCommand !== undefined ? { buildCommand: patch.buildCommand } : {}),
        ...(patch.startCommand !== undefined ? { startCommand: patch.startCommand } : {}),
        ...(safeOutput !== undefined ? { outputDirectory: safeOutput } : {}),
        ...(patch.runtimeId !== undefined ? { runtimeId: patch.runtimeId } : {}),
        ...(patch.packageManager !== undefined ? { packageManager: patch.packageManager } : {}),
        ...(patch.healthCheck !== undefined
          ? { healthCheck: stripUndefined(patch.healthCheck) as Partial<z.infer<typeof HealthCheckConfigSchema>> }
          : {}),
        ...(patch.restartPolicy !== undefined ? { restartPolicy: patch.restartPolicy } : {}),
        ...(patch.maxRestarts !== undefined ? { maxRestarts: patch.maxRestarts } : {}),
      });

      recordAudit(ctx, request, {
        action: 'app.updated',
        resourceType: 'application',
        resourceId: application.id,
        summary: `Updated application '${application.slug}'.`,
      });

      return { application };
    },
  );

  typed.delete(
    '/api/v1/apps/:id',
    {
      preHandler: [guards.requirePermission('apps:delete'), guards.requireCsrf],
      schema: {
        tags: ['apps'],
        summary: 'Delete an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const existing = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!existing) throw new NotFoundError('Application', request.params.id);
      ctx.dbContext.repos.applications.delete(request.params.id);

      recordAudit(ctx, request, {
        action: 'app.deleted',
        resourceType: 'application',
        resourceId: request.params.id,
        summary: `Deleted application '${existing.slug}'.`,
      });

      return { ok: true as const };
    },
  );

  typed.get(
    '/api/v1/apps/:id/environments',
    {
      preHandler: [guards.requirePermission('env:read_keys')],
      schema: {
        tags: ['environments'],
        summary: 'List environments provisioned for an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                applicationId: z.string(),
                name: EnvEnvironmentSchema,
                description: z.string().nullable(),
                isDefault: z.boolean(),
                createdAt: z.string(),
                updatedAt: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.id)) {
        throw new NotFoundError('Application', request.params.id);
      }
      return {
        items: ctx.dbContext.repos.environments.listEnvironments(request.params.id),
      };
    },
  );

  typed.get(
    '/api/v1/apps/:id/env',
    {
      preHandler: [guards.requirePermission('env:read_keys')],
      schema: {
        tags: ['environments'],
        summary: 'List environment variable keys and metadata (values are never returned)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          environment: EnvEnvironmentSchema.optional(),
          scope: EnvScopeSchema.optional(),
        }),
        response: {
          200: z.object({ items: z.array(EnvVarMetadataSchema) }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.id)) {
        throw new NotFoundError('Application', request.params.id);
      }
      const items = ctx.dbContext.repos.environments.listVariableMetadata(request.params.id, {
        ...(request.query.environment ? { environment: request.query.environment } : {}),
        ...(request.query.scope ? { scope: request.query.scope } : {}),
      });
      return { items };
    },
  );

  typed.put(
    '/api/v1/apps/:id/env',
    {
      preHandler: [guards.requirePermission('env:write'), guards.requireCsrf],
      schema: {
        tags: ['environments'],
        summary: 'Set (create or update) an environment variable (value is encrypted at rest)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: EnvVarInputSchema,
        response: {
          200: z.object({ variable: EnvVarMetadataSchema }),
        },
      },
    },
    async (request) => {
      const application = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!application) throw new NotFoundError('Application', request.params.id);

      const variable = ctx.dbContext.repos.environments.setVariable({
        applicationId: application.id,
        environment: request.body.environment,
        scope: request.body.scope,
        key: request.body.key,
        value: request.body.value,
        isSecret: request.body.isSecret,
        updatedBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'env.upserted',
        resourceType: 'application',
        resourceId: application.id,
        summary: `Updated env var '${variable.key}' (${variable.environment}/${variable.scope}).`,
        metadata: {
          key: variable.key,
          environment: variable.environment,
          scope: variable.scope,
          isSecret: variable.isSecret,
          version: variable.version,
        },
        extraSecrets: [request.body.value],
      });

      return { variable };
    },
  );

  typed.post(
    '/api/v1/apps/:id/env/bulk',
    {
      preHandler: [guards.requirePermission('env:write'), guards.requireCsrf],
      schema: {
        tags: ['environments'],
        summary: 'Bulk upsert up to 100 environment variables transactionally',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          variables: z.array(EnvVarInputSchema).min(1).max(100),
        }),
        response: {
          200: z.object({ items: z.array(EnvVarMetadataSchema) }),
        },
      },
    },
    async (request) => {
      const application = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!application) throw new NotFoundError('Application', request.params.id);

      const items = withTransaction(ctx.dbContext.db, () =>
        request.body.variables.map((entry) =>
          ctx.dbContext.repos.environments.setVariable({
            applicationId: application.id,
            environment: entry.environment,
            scope: entry.scope,
            key: entry.key,
            value: entry.value,
            isSecret: entry.isSecret,
            updatedBy: request.auth!.user.id,
          }),
        ),
      );

      recordAudit(ctx, request, {
        action: 'env.bulk_upserted',
        resourceType: 'application',
        resourceId: application.id,
        summary: `Bulk updated ${items.length} environment variable(s).`,
        metadata: {
          count: items.length,
          keys: items.map((item) => `${item.environment}:${item.scope}:${item.key}`),
        },
        extraSecrets: request.body.variables.map((v) => v.value),
      });

      return { items };
    },
  );

  typed.delete(
    '/api/v1/apps/:id/env/:environment/:scope/:key',
    {
      preHandler: [guards.requirePermission('env:write'), guards.requireCsrf],
      schema: {
        tags: ['environments'],
        summary: 'Delete an environment variable',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          id: z.string().min(1).max(128),
          environment: EnvEnvironmentSchema,
          scope: EnvScopeSchema,
          key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128),
        }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const { id, environment, scope, key } = request.params;
      if (!ctx.dbContext.repos.applications.findById(id)) {
        throw new NotFoundError('Application', id);
      }

      ctx.dbContext.repos.environments.deleteVariable(id, environment, scope, key);

      recordAudit(ctx, request, {
        action: 'env.deleted',
        resourceType: 'application',
        resourceId: id,
        summary: `Deleted env var '${key}' (${environment}/${scope}).`,
        metadata: { key, environment, scope },
      });

      return { ok: true as const };
    },
  );
}
