import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { validateAndNormalizeHostname } from '@meowdeploy/domain-manager';
import { generateOpaqueToken } from '@meowdeploy/security';
import {
  CapabilityError,
  EnvEnvironmentSchema,
  NotFoundError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const DomainSchema = z.object({
  id: z.string(),
  applicationId: z.string(),
  hostname: z.string(),
  environment: EnvEnvironmentSchema,
  isPrimary: z.boolean(),
  isWildcard: z.boolean(),
  verificationToken: z.string().nullable(),
  dnsStatus: z.enum(['pending', 'verified', 'failed']),
  routingStatus: z.enum(['pending', 'active', 'inactive', 'error']),
  lastCheckedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const CertificateSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  hostname: z.string(),
  provider: z.enum(['upstream', 'acme_dns01', 'manual']),
  certPath: z.string().nullable(),
  keyPath: z.string().nullable(),
  issuer: z.string().nullable(),
  status: z.enum(['pending', 'active', 'expiring', 'expired', 'failed']),
  issuedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const DnsVerificationSchema = z.object({
  hostname: z.string(),
  verificationRecordName: z.string(),
  expectedToken: z.string().nullable(),
  ownershipVerified: z.boolean(),
  txtRecordsFound: z.array(z.string()),
  probeHostname: z.string(),
  ipv4Addresses: z.array(z.string()),
  ipv6Addresses: z.array(z.string()),
  cnameTargets: z.array(z.string()),
  resolvesToHost: z.boolean(),
  matchesExpectedIp: z.boolean().nullable(),
  dnsStatus: z.enum(['verified', 'failed']),
  routingNote: z.string(),
  checkedAt: z.string(),
  errors: z.array(z.string()),
});

const Dns01ProviderInputSchema = z.discriminatedUnion('providerType', [
  z.object({
    providerType: z.literal('cloudflare'),
    apiToken: z.string().min(10).max(512),
    zoneId: z.string().min(8).max(128),
  }),
  z.object({
    providerType: z.literal('webhook'),
    createUrl: z.string().url().max(2048),
    deleteUrl: z.string().url().max(2048),
    authToken: z.string().min(1).max(1024).optional(),
  }),
  z.object({
    providerType: z.literal('manual'),
  }),
]);

async function triggerRouteSync(ctx: ServerContext): Promise<void> {
  try {
    if (ctx.syncIngressRoutes) {
      await ctx.syncIngressRoutes();
    } else if (ctx.domainManager) {
      await ctx.domainManager.syncRoutes(ctx.ingressManager?.getStatus().httpBound ?? false);
    }
  } catch (err) {
    ctx.logger.warn('ingress.route_sync_failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export function registerDomainRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/domains',
    {
      preHandler: [guards.requirePermission('domains:read')],
      schema: {
        tags: ['domains'],
        summary: 'List all attached domains',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ items: z.array(DomainSchema) }),
        },
      },
    },
    async () => ({ items: ctx.dbContext.repos.domains.listAll() }),
  );

  typed.get(
    '/api/v1/apps/:appId/domains',
    {
      preHandler: [guards.requirePermission('domains:read')],
      schema: {
        tags: ['domains'],
        summary: 'List domains attached to an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ appId: z.string().min(1).max(128) }),
        response: {
          200: z.object({ items: z.array(DomainSchema) }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.appId)) {
        throw new NotFoundError('Application', request.params.appId);
      }
      return { items: ctx.dbContext.repos.domains.listByApplication(request.params.appId) };
    },
  );

  typed.get(
    '/api/v1/domains/:id',
    {
      preHandler: [guards.requirePermission('domains:read')],
      schema: {
        tags: ['domains'],
        summary: 'Get a single domain record',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ domain: DomainSchema }),
        },
      },
    },
    async (request) => {
      const domain = ctx.dbContext.repos.domains.findById(request.params.id);
      if (!domain) throw new NotFoundError('Domain', request.params.id);
      return { domain };
    },
  );

  typed.post(
    '/api/v1/apps/:appId/domains',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['domains'],
        summary: 'Attach a domain to an application and synchronize ingress routes',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ appId: z.string().min(1).max(128) }),
        body: z.object({
          hostname: z.string().min(1).max(255),
          environment: EnvEnvironmentSchema.default('production'),
          isPrimary: z.boolean().default(false),
        }),
        response: {
          201: z.object({ domain: DomainSchema }),
        },
      },
    },
    async (request, reply) => {
      const application = ctx.dbContext.repos.applications.findById(request.params.appId);
      if (!application) throw new NotFoundError('Application', request.params.appId);

      let domain;
      if (ctx.domainManager) {
        domain = ctx.domainManager.addDomain({
          applicationId: application.id,
          hostname: request.body.hostname,
          environment: request.body.environment,
          isPrimary: request.body.isPrimary,
        });
      } else {
        const { hostname, isWildcard } = validateAndNormalizeHostname(request.body.hostname);
        const verificationToken = `md-verify-${generateOpaqueToken(16)}`;
        domain = ctx.dbContext.repos.domains.create({
          applicationId: application.id,
          hostname,
          environment: request.body.environment,
          isPrimary: false,
          isWildcard,
          verificationToken,
        });
        if (request.body.isPrimary) {
          domain = ctx.dbContext.repos.domains.setPrimary(domain.id);
        }
      }

      await triggerRouteSync(ctx);
      const refreshed = ctx.dbContext.repos.domains.findById(domain.id) ?? domain;

      recordAudit(ctx, request, {
        action: 'domain.created',
        resourceType: 'domain',
        resourceId: refreshed.id,
        summary: `Attached domain '${refreshed.hostname}' to application '${application.slug}'.`,
        metadata: {
          applicationId: application.id,
          environment: refreshed.environment,
          isWildcard: refreshed.isWildcard,
        },
      });

      return reply.status(201).send({ domain: refreshed });
    },
  );

  typed.post(
    '/api/v1/apps/:appId/domains/preview',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['domains'],
        summary: 'Create or retrieve a pull-request preview domain for an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ appId: z.string().min(1).max(128) }),
        body: z.object({
          prNumber: z.number().int().min(1).max(999_999_999),
          baseDomain: z.string().min(1).max(255),
        }),
        response: {
          201: z.object({ domain: DomainSchema }),
        },
      },
    },
    async (request, reply) => {
      if (!ctx.domainManager) {
        throw new CapabilityError(
          'domain_manager',
          'Domain manager is not attached to this API server.',
        );
      }
      const domain = ctx.domainManager.createPreviewDomain({
        applicationId: request.params.appId,
        prNumber: request.body.prNumber,
        baseDomain: request.body.baseDomain,
      });
      await triggerRouteSync(ctx);
      const refreshed = ctx.dbContext.repos.domains.findById(domain.id) ?? domain;
      recordAudit(ctx, request, {
        action: 'domain.preview_created',
        resourceType: 'domain',
        resourceId: refreshed.id,
        summary: `Created preview domain '${refreshed.hostname}' for PR #${request.body.prNumber}.`,
      });
      return reply.status(201).send({ domain: refreshed });
    },
  );

  typed.delete(
    '/api/v1/apps/:appId/domains/preview/:prNumber',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['domains'],
        summary: 'Clean up preview domains for a pull request',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          appId: z.string().min(1).max(128),
          prNumber: z.coerce.number().int().min(1).max(999_999_999),
        }),
        response: {
          200: z.object({ removed: z.array(z.string()) }),
        },
      },
    },
    async (request) => {
      if (!ctx.domainManager) {
        throw new CapabilityError(
          'domain_manager',
          'Domain manager is not attached to this API server.',
        );
      }
      const removed = ctx.domainManager.cleanupPreviewDomains(
        request.params.appId,
        request.params.prNumber,
      );
      if (removed.length > 0) {
        await triggerRouteSync(ctx);
        recordAudit(ctx, request, {
          action: 'domain.preview_cleaned',
          resourceType: 'application',
          resourceId: request.params.appId,
          summary: `Removed ${removed.length} preview domain(s) for PR #${request.params.prNumber}.`,
        });
      }
      return { removed };
    },
  );

  typed.post(
    '/api/v1/domains/:id/primary',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['domains'],
        summary: 'Mark a domain as the primary domain for its app and environment',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ domain: DomainSchema }),
        },
      },
    },
    async (request) => {
      const domain = ctx.domainManager
        ? ctx.domainManager.setPrimaryDomain(request.params.id)
        : ctx.dbContext.repos.domains.setPrimary(request.params.id);
      recordAudit(ctx, request, {
        action: 'domain.set_primary',
        resourceType: 'domain',
        resourceId: domain.id,
        summary: `Marked domain '${domain.hostname}' as primary.`,
      });
      return { domain };
    },
  );

  typed.post(
    '/api/v1/domains/:id/verify',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['domains'],
        summary: 'Verify domain DNS ownership TXT record and resolution',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            domain: DomainSchema,
            verification: DnsVerificationSchema,
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.domainManager) {
        throw new CapabilityError(
          'domain_manager',
          'Domain verification engine is not attached to this API server.',
        );
      }
      const result = await ctx.domainManager.verifyDomain(request.params.id);
      recordAudit(ctx, request, {
        action: 'domain.verified',
        resourceType: 'domain',
        resourceId: result.domain.id,
        summary: `DNS verification for '${result.domain.hostname}' returned '${result.verification.dnsStatus}'.`,
      });
      return result;
    },
  );

  typed.delete(
    '/api/v1/domains/:id',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['domains'],
        summary: 'Detach and delete a domain and any associated certificate',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const existing = ctx.dbContext.repos.domains.findById(request.params.id);
      if (!existing) throw new NotFoundError('Domain', request.params.id);

      if (ctx.certificateManager) {
        await ctx.certificateManager.removeCertificate(existing.id);
      }
      ctx.dbContext.repos.domains.delete(request.params.id);
      await triggerRouteSync(ctx);

      recordAudit(ctx, request, {
        action: 'domain.deleted',
        resourceType: 'domain',
        resourceId: request.params.id,
        summary: `Deleted domain '${existing.hostname}'.`,
      });

      return { ok: true as const };
    },
  );

  // ---- Certificate endpoints ----

  typed.get(
    '/api/v1/certificates',
    {
      preHandler: [guards.requirePermission('domains:read')],
      schema: {
        tags: ['certificates'],
        summary: 'List all certificates (metadata only; keys and DNS credentials are never exposed)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ items: z.array(CertificateSchema) }),
        },
      },
    },
    async () => ({ items: ctx.dbContext.repos.domains.listAllCertificates() }),
  );

  typed.get(
    '/api/v1/domains/:id/certificate',
    {
      preHandler: [guards.requirePermission('domains:read')],
      schema: {
        tags: ['certificates'],
        summary: 'Inspect certificate metadata and pending DNS-01 challenge for a domain',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            certificate: CertificateSchema.nullable(),
            pendingChallenge: z
              .object({
                txtRecordName: z.string(),
                txtRecordValue: z.string(),
                createdAt: z.string(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.domains.findById(request.params.id)) {
        throw new NotFoundError('Domain', request.params.id);
      }
      const certificate = ctx.dbContext.repos.domains.findCertificateByDomainId(request.params.id);
      const pending = ctx.certificateManager?.getPendingChallenge(request.params.id) ?? null;
      return {
        certificate,
        pendingChallenge: pending
          ? {
              txtRecordName: pending.txtRecordName,
              txtRecordValue: pending.txtRecordValue,
              createdAt: pending.createdAt,
            }
          : null,
      };
    },
  );

  typed.post(
    '/api/v1/domains/:id/certificate',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['certificates'],
        summary: 'Configure upstream TLS, install a manual cert bundle, or issue an ACME DNS-01 cert',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z.discriminatedUnion('provider', [
          z.object({
            provider: z.literal('upstream'),
            issuer: z.string().min(1).max(128).optional(),
          }),
          z.object({
            provider: z.literal('manual'),
            certPem: z.string().min(50).max(65_536),
            keyPem: z.string().min(50).max(32_768),
          }),
          z.object({
            provider: z.literal('acme_dns01'),
            email: z.string().email().max(254),
            directoryUrl: z.string().url().max(1024).optional(),
            dnsProvider: Dns01ProviderInputSchema,
          }),
        ]),
        response: {
          200: z.object({
            mode: z.enum(['upstream', 'issued', 'pending_manual_dns']),
            certificate: CertificateSchema,
            pendingChallenge: z
              .object({
                txtRecordName: z.string(),
                txtRecordValue: z.string(),
                createdAt: z.string(),
              })
              .optional(),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.certificateManager) {
        throw new CapabilityError(
          'certificate_manager',
          'Certificate manager is not attached to this API server.',
        );
      }

      const domainId = request.params.id;
      const body = request.body;

      if (body.provider === 'upstream') {
        const certificate = ctx.certificateManager.configureUpstreamTls(domainId, body.issuer);
        recordAudit(ctx, request, {
          action: 'certificate.upstream_configured',
          resourceType: 'certificate',
          resourceId: certificate.id,
          summary: `Configured upstream TLS metadata for '${certificate.hostname}'.`,
        });
        return { mode: 'upstream' as const, certificate };
      }

      if (body.provider === 'manual') {
        const certificate = await ctx.certificateManager.installManualCertificate(
          domainId,
          body.certPem,
          body.keyPem,
        );
        recordAudit(ctx, request, {
          action: 'certificate.manual_installed',
          resourceType: 'certificate',
          resourceId: certificate.id,
          summary: `Installed validated manual TLS certificate for '${certificate.hostname}'.`,
        });
        return { mode: 'issued' as const, certificate };
      }

      const acmeRes = await ctx.certificateManager.requestAcmeDns01Certificate(domainId, {
        email: body.email,
        dnsProvider:
          body.dnsProvider.providerType === 'webhook'
            ? {
                providerType: 'webhook',
                createUrl: body.dnsProvider.createUrl,
                deleteUrl: body.dnsProvider.deleteUrl,
                ...(body.dnsProvider.authToken ? { authToken: body.dnsProvider.authToken } : {}),
              }
            : body.dnsProvider,
        ...(body.directoryUrl ? { directoryUrl: body.directoryUrl } : {}),
      });

      recordAudit(ctx, request, {
        action:
          acmeRes.mode === 'issued'
            ? 'certificate.acme_issued'
            : 'certificate.acme_pending',
        resourceType: 'certificate',
        resourceId: acmeRes.certificate.id,
        summary:
          acmeRes.mode === 'issued'
            ? `Issued ACME DNS-01 certificate for '${acmeRes.certificate.hostname}'.`
            : `Started manual ACME DNS-01 challenge for '${acmeRes.certificate.hostname}'.`,
      });

      if (acmeRes.mode === 'pending_manual_dns') {
        return {
          mode: 'pending_manual_dns' as const,
          certificate: acmeRes.certificate,
          pendingChallenge: {
            txtRecordName: acmeRes.pending.txtRecordName,
            txtRecordValue: acmeRes.pending.txtRecordValue,
            createdAt: acmeRes.pending.createdAt,
          },
        };
      }

      return { mode: 'issued' as const, certificate: acmeRes.certificate };
    },
  );

  typed.post(
    '/api/v1/domains/:id/certificate/finalize',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['certificates'],
        summary: 'Finalize a pending two-step manual ACME DNS-01 challenge',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ certificate: CertificateSchema }),
        },
      },
    },
    async (request) => {
      if (!ctx.certificateManager) {
        throw new CapabilityError(
          'certificate_manager',
          'Certificate manager is not attached to this API server.',
        );
      }
      const certificate = await ctx.certificateManager.finalizePendingChallenge(request.params.id);
      recordAudit(ctx, request, {
        action: 'certificate.acme_finalized',
        resourceType: 'certificate',
        resourceId: certificate.id,
        summary: `Finalized ACME DNS-01 certificate for '${certificate.hostname}'.`,
      });
      return { certificate };
    },
  );

  typed.post(
    '/api/v1/domains/:id/certificate/renew',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['certificates'],
        summary: 'Renew an automated ACME DNS-01 certificate immediately',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ certificate: CertificateSchema }),
        },
      },
    },
    async (request) => {
      if (!ctx.certificateManager) {
        throw new CapabilityError(
          'certificate_manager',
          'Certificate manager is not attached to this API server.',
        );
      }
      const certificate = await ctx.certificateManager.renewCertificate(request.params.id);
      recordAudit(ctx, request, {
        action: 'certificate.renewed',
        resourceType: 'certificate',
        resourceId: certificate.id,
        summary: `Renewed TLS certificate for '${certificate.hostname}'.`,
      });
      return { certificate };
    },
  );

  typed.delete(
    '/api/v1/domains/:id/certificate',
    {
      preHandler: [guards.requirePermission('domains:write'), guards.requireCsrf],
      schema: {
        tags: ['certificates'],
        summary: 'Delete a domain certificate and reload ingress TLS contexts',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      if (!ctx.certificateManager) {
        throw new CapabilityError(
          'certificate_manager',
          'Certificate manager is not attached to this API server.',
        );
      }
      await ctx.certificateManager.removeCertificate(request.params.id);
      recordAudit(ctx, request, {
        action: 'certificate.deleted',
        resourceType: 'domain',
        resourceId: request.params.id,
        summary: `Deleted TLS certificate for domain '${request.params.id}'.`,
      });
      return { ok: true as const };
    },
  );

  typed.post(
    '/api/v1/certificates/check-expiries',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['certificates'],
        summary: 'Run certificate expiry monitoring and optional automated DNS-01 renewals',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z
          .object({
            autoRenew: z.boolean().default(true),
          })
          .nullable()
          .optional(),
        response: {
          200: z.object({
            checked: z.number(),
            expiring: z.array(z.string()),
            expired: z.array(z.string()),
            renewed: z.array(z.string()),
            renewalFailed: z.array(
              z.object({
                domainId: z.string(),
                hostname: z.string(),
                error: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.certificateManager) {
        throw new CapabilityError(
          'certificate_manager',
          'Certificate manager is not attached to this API server.',
        );
      }
      const summary = await ctx.certificateManager.checkExpiriesAndRenew({
        autoRenew: request.body?.autoRenew ?? true,
      });
      recordAudit(ctx, request, {
        action: 'certificate.expiry_check',
        resourceType: 'certificate',
        summary: `Checked ${summary.checked} cert(s): ${summary.expiring.length} expiring, ${summary.expired.length} expired, ${summary.renewed.length} renewed.`,
      });
      return summary;
    },
  );
}
