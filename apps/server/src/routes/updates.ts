import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { CapabilityError } from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

export function registerUpdateRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  const requireUpdateManager = () => {
    if (!ctx.updateManager) {
      throw new CapabilityError('updater', 'Update manager is not configured on this server.');
    }
    return ctx.updateManager;
  };

  typed.get(
    '/api/v1/updates/status',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['updates'],
        summary: 'Report current version, install layout, installed releases, and rollback status',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            currentVersion: z.string(),
            installLayout: z.enum(['versioned_release', 'source_checkout']),
            releasesDir: z.string(),
            currentLinkPath: z.string(),
            currentReleaseTarget: z.string().nullable(),
            installedReleases: z.array(z.string()),
            previousRelease: z.string().nullable(),
            canRollback: z.boolean(),
            manifestConfigured: z.boolean(),
            requireSignature: z.boolean(),
            lastUpdate: z
              .object({
                action: z.enum(['update', 'rollback']),
                fromVersion: z.string().nullable(),
                toVersion: z.string(),
                at: z.string(),
                backupId: z.string().nullable(),
                artifactSha256: z.string().nullable(),
                signatureVerified: z.boolean(),
              })
              .nullable(),
          }),
        },
      },
    },
    async () => requireUpdateManager().getVersionInfo(),
  );

  typed.post(
    '/api/v1/updates/check',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['updates'],
        summary: 'Check for a newer release using an SSRF-protected manifest fetch',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z
          .object({
            manifestUrl: z.string().url().optional(),
          })
          .default({}),
        response: {
          200: z.object({
            configured: z.boolean(),
            updateAvailable: z.boolean(),
            currentVersion: z.string(),
            latestVersion: z.string().nullable(),
            reason: z.string().optional(),
            manifest: z
              .object({
                version: z.string(),
                artifactUrl: z.string(),
                sha256: z.string(),
                minNodeMajor: z.number().optional(),
                releaseNotes: z.string().optional(),
                publishedAt: z.string().optional(),
                hasSignature: z.boolean(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request) => {
      const mgr = requireUpdateManager();
      const result = await mgr.checkForUpdate(
        request.body.manifestUrl ? { manifestUrl: request.body.manifestUrl } : {},
      );
      return {
        configured: result.configured,
        updateAvailable: result.updateAvailable,
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        ...(result.reason ? { reason: result.reason } : {}),
        manifest: result.manifest
          ? {
              version: result.manifest.version,
              artifactUrl: result.manifest.artifactUrl,
              sha256: result.manifest.sha256,
              ...(result.manifest.minNodeMajor !== undefined
                ? { minNodeMajor: result.manifest.minNodeMajor }
                : {}),
              ...(result.manifest.releaseNotes !== undefined
                ? { releaseNotes: result.manifest.releaseNotes }
                : {}),
              ...(result.manifest.publishedAt !== undefined
                ? { publishedAt: result.manifest.publishedAt }
                : {}),
              hasSignature: Boolean(result.manifest.signatureBase64),
            }
          : null,
      };
    },
  );

  typed.post(
    '/api/v1/updates/rollback',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['updates'],
        summary: 'Atomically roll back current release symlink to the previous release',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          confirm: z.literal(true),
        }),
        response: {
          200: z.object({
            fromVersion: z.string().nullable(),
            toVersion: z.string(),
            releasePath: z.string(),
            restartRequired: z.literal(true),
          }),
        },
      },
    },
    async (request) => {
      const mgr = requireUpdateManager();
      const rolled = mgr.rollbackUpdate();
      recordAudit(ctx, request, {
        action: 'update.rolled_back',
        resourceType: 'platform',
        summary: `Rolled back release symlink from ${rolled.fromVersion ?? 'unknown'} to ${rolled.toVersion}.`,
        metadata: { fromVersion: rolled.fromVersion, toVersion: rolled.toVersion },
      });
      return { ...rolled, restartRequired: true as const };
    },
  );
}
