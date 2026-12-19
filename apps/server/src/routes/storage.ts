import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { measureDirectorySize } from '@meowdeploy/monitoring';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  ensureAppDirectories,
  NotFoundError,
  PathSecurityError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const VolumeSchema = z.object({
  id: z.string(),
  applicationId: z.string(),
  name: z.string(),
  relativePath: z.string(),
  description: z.string().nullable(),
  sizeBytes: z.number(),
  lastMeasuredAt: z.string().nullable(),
  createdAt: z.string(),
});

function sanitizeVolumeSubpath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('\0')) {
    throw new PathSecurityError('Volume path must be a non-empty relative path inside shared/.');
  }
  if (path.isAbsolute(raw.trim())) {
    throw new PathSecurityError('Absolute paths are not allowed for persistent volumes.');
  }
  const normalized = path.posix.normalize(trimmed);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new PathSecurityError('Volume path must not escape the application shared/ directory.');
  }
  return normalized;
}

export function registerStorageRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/apps/:id/storage',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['storage'],
        summary: 'List persistent shared/ volumes for an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            sharedDir: z.string(),
            items: z.array(VolumeSchema),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.id)) {
        throw new NotFoundError('Application', request.params.id);
      }
      const appPaths = ensureAppDirectories(ctx.config.homeDir, request.params.id);
      return {
        sharedDir: appPaths.shared,
        items: ctx.dbContext.repos.volumes.listByApplication(request.params.id),
      };
    },
  );

  typed.post(
    '/api/v1/apps/:id/storage',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['storage'],
        summary: 'Create a persistent volume directory under shared/ (preserved across deployments)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          name: z.string().trim().min(1).max(64),
          relativePath: z.string().trim().min(1).max(128),
          description: z.string().trim().max(300).nullable().optional(),
        }),
        response: { 201: z.object({ volume: VolumeSchema }) },
      },
    },
    async (request, reply) => {
      const appRecord = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!appRecord) throw new NotFoundError('Application', request.params.id);

      const safeName = assertSafeIdentifier(request.body.name.toLowerCase(), 'volume name');
      const relPath = sanitizeVolumeSubpath(request.body.relativePath);
      const appPaths = ensureAppDirectories(ctx.config.homeDir, appRecord.id);
      const fullPath = assertPathWithinBase(appPaths.shared, path.join(appPaths.shared, relPath));

      fs.mkdirSync(fullPath, { recursive: true, mode: 0o700 });
      fs.chmodSync(fullPath, 0o700);

      const volume = ctx.dbContext.repos.volumes.create({
        applicationId: appRecord.id,
        name: safeName,
        relativePath: relPath,
        description: request.body.description ?? null,
      });

      recordAudit(ctx, request, {
        action: 'storage.volume_created',
        resourceType: 'application',
        resourceId: appRecord.id,
        summary: `Created persistent volume '${volume.name}' (shared/${volume.relativePath}).`,
      });

      return reply.status(201).send({ volume });
    },
  );

  typed.post(
    '/api/v1/apps/:id/storage/:volumeId/measure',
    {
      preHandler: [guards.requirePermission('apps:read'), guards.requireCsrf],
      schema: {
        tags: ['storage'],
        summary: 'Measure bounded disk usage for a persistent volume (symlink-safe)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          id: z.string().min(1).max(128),
          volumeId: z.string().min(1).max(128),
        }),
        response: {
          200: z.object({
            volume: VolumeSchema,
            fileCount: z.number(),
            dirCount: z.number(),
            truncated: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const vol = ctx.dbContext.repos.volumes.findById(request.params.volumeId);
      if (!vol || vol.applicationId !== request.params.id) {
        throw new NotFoundError('Persistent volume', request.params.volumeId);
      }
      const appPaths = ensureAppDirectories(ctx.config.homeDir, vol.applicationId);
      const fullPath = assertPathWithinBase(
        appPaths.shared,
        path.join(appPaths.shared, vol.relativePath),
      );
      const usage = measureDirectorySize(fullPath, appPaths.shared);
      const updated = ctx.dbContext.repos.volumes.updateUsage(vol.id, usage.bytes);
      return {
        volume: updated,
        fileCount: usage.fileCount,
        dirCount: usage.dirCount,
        truncated: usage.truncated,
      };
    },
  );

  typed.get(
    '/api/v1/apps/:id/storage/:volumeId/entries',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['storage'],
        summary: 'List direct entries inside a persistent volume (read-only metadata)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          id: z.string().min(1).max(128),
          volumeId: z.string().min(1).max(128),
        }),
        querystring: z.object({
          subpath: z.string().max(256).optional(),
        }),
        response: {
          200: z.object({
            relativePath: z.string(),
            entries: z.array(
              z.object({
                name: z.string(),
                kind: z.enum(['file', 'directory', 'symlink']),
                sizeBytes: z.number(),
                modifiedAt: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const vol = ctx.dbContext.repos.volumes.findById(request.params.volumeId);
      if (!vol || vol.applicationId !== request.params.id) {
        throw new NotFoundError('Persistent volume', request.params.volumeId);
      }
      const appPaths = ensureAppDirectories(ctx.config.homeDir, vol.applicationId);
      const volRoot = assertPathWithinBase(
        appPaths.shared,
        path.join(appPaths.shared, vol.relativePath),
      );
      const targetDir = request.query.subpath
        ? assertPathWithinBase(volRoot, path.join(volRoot, sanitizeVolumeSubpath(request.query.subpath)))
        : volRoot;

      if (!fs.existsSync(targetDir)) {
        return { relativePath: vol.relativePath, entries: [] };
      }

      const dirents = fs.readdirSync(targetDir, { withFileTypes: true }).slice(0, 200);
      const entries = dirents.map((d) => {
        const stat = fs.lstatSync(path.join(targetDir, d.name));
        return {
          name: d.name,
          kind: d.isSymbolicLink()
            ? ('symlink' as const)
            : d.isDirectory()
              ? ('directory' as const)
              : ('file' as const),
          sizeBytes: d.isFile() ? stat.size : 0,
          modifiedAt: stat.mtime.toISOString(),
        };
      });
      return { relativePath: vol.relativePath, entries };
    },
  );

  typed.delete(
    '/api/v1/apps/:id/storage/:volumeId',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['storage'],
        summary: 'Detach a persistent volume (deletes files only when deleteFiles=true)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          id: z.string().min(1).max(128),
          volumeId: z.string().min(1).max(128),
        }),
        querystring: z.object({
          deleteFiles: z.coerce.boolean().default(false),
        }),
        response: { 200: z.object({ ok: z.literal(true), filesDeleted: z.boolean() }) },
      },
    },
    async (request) => {
      const vol = ctx.dbContext.repos.volumes.findById(request.params.volumeId);
      if (!vol || vol.applicationId !== request.params.id) {
        throw new NotFoundError('Persistent volume', request.params.volumeId);
      }

      let filesDeleted = false;
      if (request.query.deleteFiles) {
        const appPaths = ensureAppDirectories(ctx.config.homeDir, vol.applicationId);
        const fullPath = assertPathWithinBase(
          appPaths.shared,
          path.join(appPaths.shared, vol.relativePath),
        );
        if (fs.existsSync(fullPath)) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          filesDeleted = true;
        }
      }

      ctx.dbContext.repos.volumes.delete(vol.id);
      recordAudit(ctx, request, {
        action: 'storage.volume_deleted',
        resourceType: 'application',
        resourceId: vol.applicationId,
        summary: `Removed persistent volume '${vol.name}' (filesDeleted=${filesDeleted}).`,
      });
      return { ok: true as const, filesDeleted };
    },
  );
}
