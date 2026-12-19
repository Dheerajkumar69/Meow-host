import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  CapabilityError,
  ConflictError,
  NotFoundError,
  PaginationQuerySchema,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const BackupKindSchema = z.enum(['database', 'volume', 'full']);
const BackupStatusSchema = z.enum(['creating', 'verified', 'failed', 'restored']);

const BackupRecordSchema = z.object({
  id: z.string(),
  kind: BackupKindSchema,
  targetId: z.string().nullable(),
  filePath: z.string(),
  sizeBytes: z.number(),
  sha256: z.string().nullable(),
  status: BackupStatusSchema,
  notes: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  verifiedAt: z.string().nullable(),
});

export function registerBackupRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  const requireBackupService = () => {
    if (!ctx.backupService) {
      throw new CapabilityError('backups', 'Backup service is not configured on this server.');
    }
    return ctx.backupService;
  };

  typed.get(
    '/api/v1/backups',
    {
      preHandler: [guards.requirePermission('backups:read')],
      schema: {
        tags: ['backups'],
        summary: 'List platform, volume, and full backups (paginated, filterable)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: PaginationQuerySchema.extend({
          kind: BackupKindSchema.optional(),
          targetId: z.string().min(1).max(128).optional(),
          status: BackupStatusSchema.optional(),
        }),
        response: {
          200: z.object({
            items: z.array(BackupRecordSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
            encryptionKeyNotice: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const result = ctx.dbContext.repos.backups.list({
        page: request.query.page,
        limit: request.query.limit,
        ...(request.query.kind ? { kind: request.query.kind } : {}),
        ...(request.query.targetId ? { targetId: request.query.targetId } : {}),
        ...(request.query.status ? { status: request.query.status } : {}),
      });
      return {
        ...result,
        page: request.query.page,
        limit: request.query.limit,
        encryptionKeyNotice:
          'Full backups exclude data/encryption/keyring.json by design. Back up the keyring separately.',
      };
    },
  );

  // Registered before /:id so Fastify matches /export deterministically.
  typed.get(
    '/api/v1/backups/export',
    {
      preHandler: [guards.requirePermission('backups:read')],
      schema: {
        tags: ['backups'],
        summary: 'Download redacted structural platform metadata JSON (zero secrets)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
    },
    async (request, reply) => {
      const svc = requireBackupService();
      const payload = svc.exportMetadataJson();
      recordAudit(ctx, request, {
        action: 'backup.metadata_exported',
        resourceType: 'backup',
        summary: 'Exported redacted platform metadata JSON.',
      });
      reply.header('Content-Disposition', 'attachment; filename="meowdeploy-metadata-export.json"');
      reply.header('Cache-Control', 'no-store');
      return reply.type('application/json; charset=utf-8').send(payload);
    },
  );

  typed.get(
    '/api/v1/backups/:id',
    {
      preHandler: [guards.requirePermission('backups:read')],
      schema: {
        tags: ['backups'],
        summary: 'Get a single backup record',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: { 200: z.object({ backup: BackupRecordSchema }) },
      },
    },
    async (request) => {
      const backup = ctx.dbContext.repos.backups.findById(request.params.id);
      if (!backup) throw new NotFoundError('Backup', request.params.id);
      return { backup };
    },
  );

  typed.post(
    '/api/v1/backups',
    {
      preHandler: [guards.requirePermission('backups:write'), guards.requireCsrf],
      schema: {
        tags: ['backups'],
        summary: 'Create a verified database, volume, or full platform backup',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          kind: BackupKindSchema.default('database'),
          applicationId: z.string().min(1).max(128).optional(),
          volumeId: z.string().min(1).max(128).optional(),
          notes: z.string().trim().max(500).optional(),
          includeVolumes: z.boolean().default(true),
          includeConfig: z.boolean().default(true),
          includeCertificates: z.boolean().default(true),
        }),
        response: {
          201: z.object({
            backup: BackupRecordSchema,
            warning: z.string().optional(),
          }),
        },
      },
    },
    async (request, reply) => {
      const svc = requireBackupService();
      const { kind, applicationId, volumeId, notes, includeVolumes, includeConfig, includeCertificates } =
        request.body;

      let backup;
      let warning: string | undefined;
      if (kind === 'database') {
        backup = await svc.createDatabaseBackup({
          createdBy: request.auth!.user.id,
          notes: notes ?? null,
        });
      } else if (kind === 'volume') {
        if (!applicationId) {
          throw new ValidationError('applicationId is required when creating a volume backup.');
        }
        backup = await svc.createVolumeBackup({
          applicationId,
          ...(volumeId ? { volumeId } : {}),
          createdBy: request.auth!.user.id,
          notes: notes ?? null,
        });
      } else {
        const res = await svc.createFullBackup({
          createdBy: request.auth!.user.id,
          notes: notes ?? null,
          includeVolumes,
          includeConfig,
          includeCertificates,
        });
        backup = res.backup;
        warning = res.manifest.warning;
      }

      recordAudit(ctx, request, {
        action: 'backup.created',
        resourceType: 'backup',
        resourceId: backup.id,
        summary: `Created verified ${backup.kind} backup (${backup.sizeBytes} bytes).`,
        metadata: { kind: backup.kind, targetId: backup.targetId, sizeBytes: backup.sizeBytes },
      });

      return reply.status(201).send({
        backup,
        ...(warning ? { warning } : {}),
      });
    },
  );

  typed.post(
    '/api/v1/backups/:id/verify',
    {
      preHandler: [guards.requirePermission('backups:write'), guards.requireCsrf],
      schema: {
        tags: ['backups'],
        summary: 'Verify a backup checksum, archive headers, manifest hashes, or SQLite integrity',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            ok: z.boolean(),
            backup: BackupRecordSchema,
            sha256: z.string(),
            sizeBytes: z.number(),
            errors: z.array(z.string()),
          }),
        },
      },
    },
    async (request) => {
      const svc = requireBackupService();
      const outcome = await svc.verifyBackup(request.params.id);
      recordAudit(ctx, request, {
        action: 'backup.verified',
        resourceType: 'backup',
        resourceId: outcome.backup.id,
        summary: outcome.ok
          ? `Backup '${outcome.backup.id}' passed verification.`
          : `Backup '${outcome.backup.id}' FAILED verification.`,
        metadata: { ok: outcome.ok, errorCount: outcome.errors.length },
      });
      return {
        ok: outcome.ok,
        backup: outcome.backup,
        sha256: outcome.sha256,
        sizeBytes: outcome.sizeBytes,
        errors: outcome.errors,
      };
    },
  );

  typed.post(
    '/api/v1/backups/:id/restore',
    {
      preHandler: [guards.requirePermission('backups:write'), guards.requireCsrf],
      schema: {
        tags: ['backups'],
        summary: 'Restore a volume backup online (database/full backups require offline CLI restore)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.object({
          confirm: z.literal(true),
          createSafetyBackup: z.boolean().default(true),
        }),
        response: {
          200: z.object({
            backup: BackupRecordSchema,
            restoredPath: z.string(),
            safetyBackupId: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const svc = requireBackupService();
      const existing = ctx.dbContext.repos.backups.findById(request.params.id);
      if (!existing) throw new NotFoundError('Backup', request.params.id);

      if (existing.kind === 'database' || existing.kind === 'full') {
        throw new ConflictError(
          `Cannot restore a '${existing.kind}' backup while the server is running. Stop MeowDeploy and run: meowdeploy backup restore ${existing.id} --yes`,
          {
            backupId: existing.id,
            kind: existing.kind,
            offlineCommand: `meowdeploy backup restore ${existing.id} --yes`,
          },
        );
      }

      const restored = await svc.restoreVolumeBackup({
        backupId: existing.id,
        createSafetyBackup: request.body.createSafetyBackup,
      });

      recordAudit(ctx, request, {
        action: 'backup.restored',
        resourceType: 'backup',
        resourceId: existing.id,
        summary: `Restored volume backup '${existing.id}' (safetyBackup=${restored.safetyBackupId ?? 'none'}).`,
        metadata: { kind: existing.kind, safetyBackupId: restored.safetyBackupId },
      });

      return restored;
    },
  );

  typed.post(
    '/api/v1/backups/prune',
    {
      preHandler: [guards.requirePermission('backups:write'), guards.requireCsrf],
      schema: {
        tags: ['backups'],
        summary: 'Apply retention policy (never deletes the last verified backup per group)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z
          .object({
            keepDatabase: z.number().int().min(1).max(100).optional(),
            keepVolume: z.number().int().min(1).max(100).optional(),
            keepFull: z.number().int().min(1).max(50).optional(),
            maxAgeDays: z.number().int().min(1).max(3650).optional(),
          })
          .default({}),
        response: {
          200: z.object({
            removed: z.array(
              z.object({
                id: z.string(),
                kind: BackupKindSchema,
                filePath: z.string(),
                reason: z.string(),
              }),
            ),
            skipped: z.array(
              z.object({
                id: z.string(),
                kind: BackupKindSchema,
                reason: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const svc = requireBackupService();
      const result = svc.applyRetention({
        keepDatabase: request.body.keepDatabase ?? ctx.config.backup.retentionDatabaseCount,
        keepVolume: request.body.keepVolume ?? ctx.config.backup.retentionVolumeCount,
        keepFull: request.body.keepFull ?? ctx.config.backup.retentionFullCount,
        ...(request.body.maxAgeDays !== undefined
          ? { maxAgeDays: request.body.maxAgeDays }
          : {}),
      });
      recordAudit(ctx, request, {
        action: 'backup.pruned',
        resourceType: 'backup',
        summary: `Pruned ${result.removed.length} backup(s) under retention policy.`,
        metadata: { removedCount: result.removed.length, skippedCount: result.skipped.length },
      });
      return result;
    },
  );

  typed.delete(
    '/api/v1/backups/:id',
    {
      preHandler: [guards.requirePermission('backups:write'), guards.requireCsrf],
      schema: {
        tags: ['backups'],
        summary: 'Delete a backup file and database record',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          force: z.coerce.boolean().default(false),
        }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (request) => {
      const svc = requireBackupService();
      svc.deleteBackup(request.params.id, { force: request.query.force });
      recordAudit(ctx, request, {
        action: 'backup.deleted',
        resourceType: 'backup',
        resourceId: request.params.id,
        summary: `Deleted backup '${request.params.id}' (force=${request.query.force}).`,
      });
      return { ok: true as const };
    },
  );
}
