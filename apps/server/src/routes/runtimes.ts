import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { detectApplication } from '@meowdeploy/build-engine';
import {
  detectHostPlatform,
  listRuntimeAdapters,
  probeInstalledRuntimes,
  SUPPORTED_RUNTIMES,
} from '@meowdeploy/runtime-manager';
import {
  CapabilityError,
  getAppPaths,
  NotFoundError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const RuntimeRecordSchema = z.object({
  id: z.string(),
  runtimeName: z.string(),
  version: z.string(),
  arch: z.string(),
  glibcMin: z.string().nullable(),
  installPath: z.string(),
  sha256: z.string().nullable(),
  status: z.enum(['installing', 'ready', 'broken', 'removing']),
  installedAt: z.string(),
  referencingApps: z.number(),
});

const HostPlatformSchema = z.object({
  os: z.string(),
  arch: z.string(),
  target: z.string(),
  libc: z.enum(['glibc', 'musl', 'unknown']),
  glibcVersion: z.string().nullable(),
});

const ProbedToolSchema = z.object({
  name: z.string(),
  binary: z.string(),
  available: z.boolean(),
  path: z.string().nullable(),
  version: z.string().nullable(),
  rawOutput: z.string().nullable(),
  error: z.string().optional(),
});

export function registerRuntimeRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/runtimes/system',
    {
      preHandler: [guards.requirePermission('runtimes:read')],
      schema: {
        tags: ['runtimes'],
        summary: 'Probe real host platform, glibc version, and installed runtimes',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            platform: HostPlatformSchema,
            adapters: z.array(
              z.object({
                runtimeName: z.enum(SUPPORTED_RUNTIMES),
                supportsOfficialDownload: z.boolean(),
              }),
            ),
            tools: z.record(z.string(), ProbedToolSchema),
          }),
        },
      },
    },
    async () => {
      const [platform, tools] = await Promise.all([
        detectHostPlatform(),
        probeInstalledRuntimes(),
      ]);
      return {
        platform,
        adapters: listRuntimeAdapters(),
        tools,
      };
    },
  );

  typed.get(
    '/api/v1/runtimes',
    {
      preHandler: [guards.requirePermission('runtimes:read')],
      schema: {
        tags: ['runtimes'],
        summary: 'List managed user-space runtime installations',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            platform: HostPlatformSchema,
            items: z.array(RuntimeRecordSchema),
          }),
        },
      },
    },
    async () => {
      const platform = await detectHostPlatform();
      const items = ctx.runtimeManager
        ? ctx.runtimeManager.listInstalled()
        : ctx.dbContext.repos.runtimes.list().map((rt) => ({
            ...rt,
            referencingApps: ctx.dbContext.repos.runtimes.countReferencingApplications(rt.id),
          }));
      return { platform, items };
    },
  );

  typed.post(
    '/api/v1/runtimes/install',
    {
      preHandler: [guards.requirePermission('runtimes:write'), guards.requireCsrf],
      schema: {
        tags: ['runtimes'],
        summary: 'Install a pinned official user-space runtime with SHA-256 verification',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          runtimeName: z.enum(SUPPORTED_RUNTIMES),
          version: z
            .string()
            .trim()
            .regex(/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/, 'Version must be an exact pinned semver.'),
        }),
        response: {
          201: RuntimeRecordSchema,
        },
      },
    },
    async (request, reply) => {
      if (!ctx.runtimeManager) {
        throw new CapabilityError(
          'runtime_manager',
          'RuntimeManager is not configured on this server instance.',
        );
      }

      const installed = await ctx.runtimeManager.installRuntime({
        runtimeName: request.body.runtimeName,
        version: request.body.version,
      });
      const referencingApps = ctx.dbContext.repos.runtimes.countReferencingApplications(installed.id);

      recordAudit(ctx, request, {
        action: 'runtime.installed',
        resourceType: 'runtime',
        resourceId: installed.id,
        summary: `Installed runtime '${installed.runtimeName}@${installed.version}' (${installed.arch})`,
        metadata: { sha256: installed.sha256, status: installed.status },
      });

      return reply.status(201).send({ ...installed, referencingApps });
    },
  );

  typed.delete(
    '/api/v1/runtimes/:id',
    {
      preHandler: [guards.requirePermission('runtimes:write'), guards.requireCsrf],
      schema: {
        tags: ['runtimes'],
        summary: 'Remove an unused managed runtime installation',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      if (!ctx.runtimeManager) {
        throw new CapabilityError(
          'runtime_manager',
          'RuntimeManager is not configured on this server instance.',
        );
      }
      ctx.runtimeManager.removeRuntime(request.params.id);

      recordAudit(ctx, request, {
        action: 'runtime.removed',
        resourceType: 'runtime',
        resourceId: request.params.id,
        summary: `Removed managed runtime '${request.params.id}'`,
      });

      return { ok: true as const };
    },
  );

  typed.get(
    '/api/v1/build-cache',
    {
      preHandler: [guards.requirePermission('runtimes:read')],
      schema: {
        tags: ['runtimes'],
        summary: 'Inspect build cache size and entry metadata',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            entryCount: z.number(),
            totalBytes: z.number(),
            entries: z.array(
              z.object({
                key: z.string(),
                createdAt: z.string(),
                lastAccessedAt: z.string(),
                sizeBytes: z.number(),
                label: z.string().optional(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      if (!ctx.buildCache) {
        throw new CapabilityError(
          'build_cache',
          'BuildCacheManager is not configured on this server instance.',
        );
      }
      return ctx.buildCache.getStats();
    },
  );

  typed.post(
    '/api/v1/build-cache/prune',
    {
      preHandler: [guards.requirePermission('runtimes:write'), guards.requireCsrf],
      schema: {
        tags: ['runtimes'],
        summary: 'Prune build cache entries by size, age, or count',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z
          .object({
            maxTotalBytes: z.number().int().min(0).optional(),
            maxAgeMs: z.number().int().min(0).optional(),
            keepCount: z.number().int().min(0).optional(),
          })
          .nullable()
          .optional(),
        response: {
          200: z.object({
            removedCount: z.number(),
            freedBytes: z.number(),
            remainingCount: z.number(),
            remainingBytes: z.number(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.buildCache) {
        throw new CapabilityError(
          'build_cache',
          'BuildCacheManager is not configured on this server instance.',
        );
      }
      const body = request.body ?? {};
      const result = ctx.buildCache.prune({
        ...(body.maxTotalBytes !== undefined ? { maxTotalBytes: body.maxTotalBytes } : {}),
        ...(body.maxAgeMs !== undefined ? { maxAgeMs: body.maxAgeMs } : {}),
        ...(body.keepCount !== undefined ? { keepCount: body.keepCount } : {}),
      });

      recordAudit(ctx, request, {
        action: 'build_cache.pruned',
        resourceType: 'build_cache',
        summary: `Pruned ${result.removedCount} build cache entries (${result.freedBytes} bytes freed)`,
        metadata: { ...result },
      });

      return result;
    },
  );

  typed.post(
    '/api/v1/apps/:id/detect',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['apps'],
        summary: 'Detect framework, lockfile, and host compatibility for an application source directory',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z
          .object({
            rootDirectory: z.string().max(256).optional(),
          })
          .nullable()
          .optional(),
        response: {
          200: z.object({
            framework: z.string(),
            appType: z.enum(['static', 'server', 'worker']),
            runtime: z.string(),
            packageManager: z.string().nullable(),
            lockfile: z.string().nullable(),
            rootDirectory: z.string(),
            installCommand: z.array(z.string()).nullable(),
            buildCommand: z.array(z.string()).nullable(),
            startCommand: z.array(z.string()).nullable(),
            outputDirectory: z.string().nullable(),
            confidence: z.enum(['high', 'medium', 'low']),
            evidence: z.array(z.string()),
            warnings: z.array(z.string()),
            compatibility: z.object({
              status: z.enum(['AVAILABLE', 'UNSUPPORTED', 'MISSING_RUNTIME']),
              requiredBinary: z.string().nullable(),
              detectedVersion: z.string().nullable(),
              reason: z.string(),
            }),
          }),
        },
      },
    },
    async (request) => {
      const application = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!application) {
        throw new NotFoundError('Application', request.params.id);
      }

      const appPaths = getAppPaths(ctx.config.homeDir, application.id);
      if (!fs.existsSync(appPaths.source)) {
        throw new NotFoundError('Application source directory', application.id);
      }

      const rootDirectory = request.body?.rootDirectory ?? application.rootDirectory;
      const managedRuntime = application.runtimeId
        ? ctx.dbContext.repos.runtimes.findById(application.runtimeId)
        : null;

      return detectApplication(appPaths.source, {
        rootDirectory,
        managedRuntimeName: managedRuntime?.runtimeName ?? null,
      });
    },
  );
}
