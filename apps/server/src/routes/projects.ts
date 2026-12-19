import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  EnvEnvironmentSchema,
  NotFoundError,
  PaginationQuerySchema,
  SafeIdentifierSchema,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

export const ProjectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  defaultEnvironment: EnvEnvironmentSchema,
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export function registerProjectRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/projects',
    {
      preHandler: [guards.requirePermission('projects:read')],
      schema: {
        tags: ['projects'],
        summary: 'List projects (paginated)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: PaginationQuerySchema,
        response: {
          200: z.object({
            items: z.array(ProjectSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const result = ctx.dbContext.repos.projects.list(request.query);
      return { ...result, page: request.query.page, limit: request.query.limit };
    },
  );

  typed.get(
    '/api/v1/projects/:id',
    {
      preHandler: [guards.requirePermission('projects:read')],
      schema: {
        tags: ['projects'],
        summary: 'Get a project by ID',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ project: ProjectSchema }),
        },
      },
    },
    async (request) => {
      const project = ctx.dbContext.repos.projects.findById(request.params.id);
      if (!project) throw new NotFoundError('Project', request.params.id);
      return { project };
    },
  );

  typed.post(
    '/api/v1/projects',
    {
      preHandler: [guards.requirePermission('projects:write'), guards.requireCsrf],
      schema: {
        tags: ['projects'],
        summary: 'Create a new project',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          slug: SafeIdentifierSchema,
          name: z.string().trim().min(1).max(120),
          description: z.string().trim().max(1000).nullable().optional(),
          defaultEnvironment: EnvEnvironmentSchema.default('production'),
        }),
        response: {
          201: z.object({ project: ProjectSchema }),
        },
      },
    },
    async (request, reply) => {
      const project = ctx.dbContext.repos.projects.create({
        slug: request.body.slug,
        name: request.body.name,
        description: request.body.description ?? null,
        defaultEnvironment: request.body.defaultEnvironment,
        createdBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'project.created',
        resourceType: 'project',
        resourceId: project.id,
        summary: `Created project '${project.slug}'.`,
      });

      return reply.status(201).send({ project });
    },
  );

  typed.patch(
    '/api/v1/projects/:id',
    {
      preHandler: [guards.requirePermission('projects:write'), guards.requireCsrf],
      schema: {
        tags: ['projects'],
        summary: 'Update project metadata',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          description: z.string().trim().max(1000).nullable().optional(),
          defaultEnvironment: EnvEnvironmentSchema.optional(),
        }),
        response: {
          200: z.object({ project: ProjectSchema }),
        },
      },
    },
    async (request) => {
      const patch = request.body;
      const project = ctx.dbContext.repos.projects.update(request.params.id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.defaultEnvironment !== undefined
          ? { defaultEnvironment: patch.defaultEnvironment }
          : {}),
      });

      recordAudit(ctx, request, {
        action: 'project.updated',
        resourceType: 'project',
        resourceId: project.id,
        summary: `Updated project '${project.slug}'.`,
      });

      return { project };
    },
  );

  typed.delete(
    '/api/v1/projects/:id',
    {
      preHandler: [guards.requirePermission('projects:delete'), guards.requireCsrf],
      schema: {
        tags: ['projects'],
        summary: 'Delete a project and all associated applications',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const existing = ctx.dbContext.repos.projects.findById(request.params.id);
      if (!existing) throw new NotFoundError('Project', request.params.id);
      ctx.dbContext.repos.projects.delete(request.params.id);

      recordAudit(ctx, request, {
        action: 'project.deleted',
        resourceType: 'project',
        resourceId: request.params.id,
        summary: `Deleted project '${existing.slug}'.`,
      });

      return { ok: true as const };
    },
  );
}
