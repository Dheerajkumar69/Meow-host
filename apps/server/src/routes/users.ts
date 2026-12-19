import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction } from '@meowdeploy/database';
import { hashPassword } from '@meowdeploy/security';
import {
  AuthorizationError,
  ConflictError,
  NotFoundError,
  UserRoleSchema,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';
import { PublicUserSchema } from './auth.js';

export function registerUserRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/users',
    {
      preHandler: [guards.requirePermission('users:read')],
      schema: {
        tags: ['users'],
        summary: 'List all platform users',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ items: z.array(PublicUserSchema) }),
        },
      },
    },
    async () => ({ items: ctx.dbContext.repos.users.list() }),
  );

  typed.get(
    '/api/v1/users/:id',
    {
      preHandler: [guards.requirePermission('users:read')],
      schema: {
        tags: ['users'],
        summary: 'Get a single user by ID',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ user: PublicUserSchema }),
        },
      },
    },
    async (request) => {
      const user = ctx.dbContext.repos.users.findById(request.params.id);
      if (!user) throw new NotFoundError('User', request.params.id);
      return { user };
    },
  );

  typed.post(
    '/api/v1/users',
    {
      preHandler: [guards.requirePermission('users:write'), guards.requireCsrf],
      schema: {
        tags: ['users'],
        summary: 'Create a new platform user (no public registration)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          email: z.string().trim().toLowerCase().email().max(254),
          displayName: z.string().trim().min(1).max(100),
          password: z.string().min(10).max(1024),
          role: UserRoleSchema,
        }),
        response: {
          201: z.object({ user: PublicUserSchema }),
        },
      },
    },
    async (request, reply) => {
      const actor = request.auth!.user;
      if (request.body.role === 'owner' && actor.role !== 'owner') {
        throw new AuthorizationError('Only an owner can create another owner account.');
      }

      const passwordHash = await hashPassword(request.body.password);
      const user = ctx.dbContext.repos.users.create({
        email: request.body.email,
        displayName: request.body.displayName,
        passwordHash,
        role: request.body.role,
      });

      recordAudit(ctx, request, {
        action: 'user.created',
        resourceType: 'user',
        resourceId: user.id,
        summary: `Created user '${user.email}' with role '${user.role}'.`,
        metadata: { role: user.role },
      });

      return reply.status(201).send({ user });
    },
  );

  typed.patch(
    '/api/v1/users/:id',
    {
      preHandler: [guards.requirePermission('users:write'), guards.requireCsrf],
      schema: {
        tags: ['users'],
        summary: 'Update user display name, role, or disabled state',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          displayName: z.string().trim().min(1).max(100).optional(),
          role: UserRoleSchema.optional(),
          disabled: z.boolean().optional(),
        }),
        response: {
          200: z.object({ user: PublicUserSchema }),
        },
      },
    },
    async (request) => {
      const actor = request.auth!.user;
      const targetId = request.params.id;
      const patch = request.body;

      const updated = withTransaction(ctx.dbContext.db, () => {
        const target = ctx.dbContext.repos.users.findById(targetId);
        if (!target) throw new NotFoundError('User', targetId);

        if ((target.role === 'owner' || patch.role === 'owner') && actor.role !== 'owner') {
          throw new AuthorizationError('Only an owner can modify or assign the owner role.');
        }

        const willDemoteOwner =
          target.role === 'owner' && patch.role !== undefined && patch.role !== 'owner';
        const willDisableOwner = target.role === 'owner' && patch.disabled === true;
        if ((willDemoteOwner || willDisableOwner) && target.disabledAt === null) {
          const activeOwners = ctx.dbContext.repos.users.countByRole('owner', true);
          if (activeOwners <= 1) {
            throw new ConflictError('Cannot demote or disable the last active owner account.');
          }
        }

        if (patch.displayName !== undefined) {
          ctx.dbContext.repos.users.updateProfile(targetId, { displayName: patch.displayName });
        }
        if (patch.role !== undefined && patch.role !== target.role) {
          ctx.dbContext.repos.users.updateRole(targetId, patch.role);
        }
        if (patch.disabled !== undefined) {
          const disabledAt = patch.disabled ? ctx.now().toISOString() : null;
          ctx.dbContext.repos.users.setDisabled(targetId, disabledAt);
        }

        if (patch.disabled === true || (patch.role !== undefined && patch.role !== target.role)) {
          ctx.dbContext.repos.sessions.revokeAllForUser(targetId);
        }

        return ctx.dbContext.repos.users.findById(targetId)!;
      });

      recordAudit(ctx, request, {
        action: 'user.updated',
        resourceType: 'user',
        resourceId: updated.id,
        summary: `Updated user '${updated.email}'.`,
        metadata: {
          ...(patch.displayName !== undefined ? { displayNameChanged: true } : {}),
          ...(patch.role !== undefined ? { role: patch.role } : {}),
          ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
        },
      });

      return { user: updated };
    },
  );
}
