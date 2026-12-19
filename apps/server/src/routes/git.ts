import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  getAutomationProviderAdapter,
  listAutomationProviders,
  validateApiBaseUrl,
  verifyRemoteAccess,
} from '@meowdeploy/git-provider';
import {
  AuthorizationError,
  CapabilityError,
  ConflictError,
  hasPermission,
  NotFoundError,
  PaginationQuerySchema,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const GitProviderEnum = z.enum(['github', 'gitlab', 'bitbucket', 'generic']);
const AutomationProviderEnum = z.enum(['github', 'gitlab', 'bitbucket']);

const GitCredentialMetadataSchema = z.object({
  id: z.string(),
  provider: GitProviderEnum,
  label: z.string(),
  username: z.string().nullable(),
  scopes: z.array(z.string()),
  createdBy: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const PreviewDeploymentSchema = z.object({
  id: z.string(),
  applicationId: z.string(),
  prNumber: z.number(),
  branch: z.string(),
  commitSha: z.string().nullable(),
  title: z.string().nullable(),
  authorName: z.string().nullable(),
  htmlUrl: z.string().nullable(),
  deploymentId: z.string().nullable(),
  releaseId: z.string().nullable(),
  domainId: z.string().nullable(),
  hostname: z.string().nullable(),
  internalPort: z.number().nullable(),
  processKey: z.string().nullable(),
  status: z.enum(['building', 'running', 'failed', 'stopped', 'cleaning_up', 'closed']),
  lastError: z.string().nullable(),
  urlActive: z.boolean(),
  url: z.string().nullable(),
  routingNote: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().nullable(),
});

const WebhookEventSchema = z.object({
  id: z.string(),
  provider: GitProviderEnum,
  deliveryId: z.string(),
  eventType: z.string(),
  repositoryId: z.string().nullable(),
  signatureValid: z.boolean(),
  status: z.enum(['received', 'processed', 'ignored', 'rejected', 'failed']),
  payloadSha256: z.string(),
  errorMessage: z.string().nullable(),
  receivedAt: z.string(),
  processedAt: z.string().nullable(),
});

export function registerGitRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Provider metadata & minimal scope guidance (safe, public-style metadata behind auth).
  typed.get(
    '/api/v1/git/providers',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'List supported Git automation providers, minimal scopes, and webhook headers',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(
              z.object({
                provider: AutomationProviderEnum,
                defaultApiBaseUrl: z.string(),
                requiredScopes: z.array(
                  z.object({
                    name: z.string(),
                    access: z.enum(['read', 'write']),
                    purpose: z.string(),
                  }),
                ),
                webhookSetup: z.object({
                  signatureHeader: z.string(),
                  eventHeader: z.string(),
                  deliveryHeader: z.string(),
                  recommendedEvents: z.array(z.string()),
                  secretFormatNote: z.string(),
                }),
              }),
            ),
          }),
        },
      },
    },
    async () => ({
      items: listAutomationProviders().map((adapter) => ({
        provider: adapter.provider,
        defaultApiBaseUrl: adapter.getDefaultApiBaseUrl(),
        requiredScopes: adapter.getRequiredScopes(),
        webhookSetup: adapter.getWebhookSetupInfo(),
      })),
    }),
  );

  // ---- Git Credentials (encrypted at rest; secrets never returned) ----

  typed.get(
    '/api/v1/git/credentials',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'List stored Git provider credential metadata (secrets are never returned)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          provider: GitProviderEnum.optional(),
        }),
        response: {
          200: z.object({ items: z.array(GitCredentialMetadataSchema) }),
        },
      },
    },
    async (request) => ({
      items: ctx.dbContext.repos.gitCredentials.listMetadata(request.query.provider),
    }),
  );

  typed.post(
    '/api/v1/git/credentials',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Store an encrypted scoped Git provider token (PAT / project token / app password)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          provider: GitProviderEnum,
          label: z.string().trim().min(1).max(100),
          username: z.string().trim().min(1).max(100).nullable().optional(),
          secret: z.string().min(6).max(4096),
          scopes: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
          apiBaseUrl: z.string().trim().max(512).nullable().optional(),
          verify: z.boolean().default(false),
        }),
        response: {
          201: z.object({
            credential: GitCredentialMetadataSchema,
            verification: z
              .object({
                valid: z.boolean(),
                provider: GitProviderEnum,
                username: z.string().nullable(),
                displayName: z.string().nullable(),
                scopes: z.array(z.string()),
                warning: z.string().optional(),
                error: z.string().optional(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { provider, label, username, secret, scopes, apiBaseUrl, verify } = request.body;
      let resolvedUsername = username ?? null;
      let resolvedScopes = scopes ?? [];
      let verification = null;

      if (verify) {
        const adapter = getAutomationProviderAdapter(provider);
        if (adapter) {
          if (apiBaseUrl) {
            await validateApiBaseUrl(apiBaseUrl, adapter.getDefaultApiBaseUrl(), {
              ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
            });
          }
          verification = await adapter.verifyToken(
            { username: resolvedUsername, secret },
            {
              ...(apiBaseUrl ? { apiBaseUrl } : {}),
              ...(ctx.gitFetchImpl ? { fetchImpl: ctx.gitFetchImpl } : {}),
              ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
            },
          );
          if (!verification.valid) {
            throw new ValidationError(
              verification.error ?? 'Provider token verification failed.',
            );
          }
          if (!resolvedUsername && verification.username) {
            resolvedUsername = verification.username;
          }
          if (resolvedScopes.length === 0 && verification.scopes.length > 0) {
            resolvedScopes = verification.scopes;
          }
        }
      }

      const credential = ctx.dbContext.repos.gitCredentials.create({
        provider,
        label,
        username: resolvedUsername,
        secret,
        scopes: resolvedScopes,
        createdBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'git_credential.created',
        resourceType: 'git_credential',
        resourceId: credential.id,
        summary: `Stored ${provider} credential '${credential.label}'.`,
        metadata: { provider, label: credential.label, verified: verify },
        extraSecrets: [secret],
      });

      return reply.status(201).send({ credential, verification });
    },
  );

  typed.post(
    '/api/v1/git/credentials/:id/verify',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Verify a stored Git credential against the provider API',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        body: z
          .object({
            apiBaseUrl: z.string().trim().max(512).nullable().optional(),
          })
          .optional(),
        response: {
          200: z.object({
            valid: z.boolean(),
            provider: GitProviderEnum,
            username: z.string().nullable(),
            displayName: z.string().nullable(),
            scopes: z.array(z.string()),
            warning: z.string().optional(),
            error: z.string().optional(),
          }),
        },
      },
    },
    async (request) => {
      const dec = ctx.dbContext.repos.gitCredentials.getDecryptedSecret(request.params.id);
      const adapter = getAutomationProviderAdapter(dec.metadata.provider);
      if (!adapter) {
        throw new CapabilityError(
          'git_provider_api',
          `Provider '${dec.metadata.provider}' does not expose a token verification API.`,
        );
      }
      const apiBaseUrl = request.body?.apiBaseUrl ?? undefined;
      if (apiBaseUrl) {
        await validateApiBaseUrl(apiBaseUrl, adapter.getDefaultApiBaseUrl(), {
          ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
        });
      }
      const result = await adapter.verifyToken(
        { username: dec.metadata.username, secret: dec.secret },
        {
          ...(apiBaseUrl ? { apiBaseUrl } : {}),
          ...(ctx.gitFetchImpl ? { fetchImpl: ctx.gitFetchImpl } : {}),
          ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
        },
      );
      ctx.dbContext.repos.gitCredentials.touchLastUsed(dec.metadata.id);
      return result;
    },
  );

  typed.delete(
    '/api/v1/git/credentials/:id',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Delete a stored Git credential (creator or admin/owner only)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const meta = ctx.dbContext.repos.gitCredentials.findMetadataById(request.params.id);
      if (!meta) throw new NotFoundError('Git credential', request.params.id);

      const user = request.auth!.user;
      const isCreator = meta.createdBy !== null && meta.createdBy === user.id;
      if (!isCreator && !hasPermission(user.role, 'settings:write')) {
        throw new AuthorizationError(
          'Only the credential creator or an administrator can delete this Git credential.',
        );
      }

      ctx.dbContext.repos.gitCredentials.delete(meta.id);
      recordAudit(ctx, request, {
        action: 'git_credential.deleted',
        resourceType: 'git_credential',
        resourceId: meta.id,
        summary: `Deleted ${meta.provider} credential '${meta.label}'.`,
      });
      return { ok: true as const };
    },
  );

  // ---- Repository & Branch Picker ----

  typed.get(
    '/api/v1/git/credentials/:id/repositories',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'Browse remote repositories accessible by a stored Git credential',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          search: z.string().max(128).optional(),
          page: z.coerce.number().int().min(1).max(100).default(1),
          perPage: z.coerce.number().int().min(1).max(100).default(30),
          apiBaseUrl: z.string().max(512).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                externalId: z.string(),
                owner: z.string(),
                name: z.string(),
                fullName: z.string(),
                defaultBranch: z.string(),
                isPrivate: z.boolean(),
                cloneUrl: z.string(),
                htmlUrl: z.string(),
                description: z.string().nullable(),
                updatedAt: z.string().nullable(),
              }),
            ),
            page: z.number(),
            perPage: z.number(),
            hasMore: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const dec = ctx.dbContext.repos.gitCredentials.getDecryptedSecret(request.params.id);
      const adapter = getAutomationProviderAdapter(dec.metadata.provider);
      if (!adapter) {
        throw new CapabilityError(
          'git_provider_api',
          `Provider '${dec.metadata.provider}' does not support repository browsing.`,
        );
      }
      const res = await adapter.listRepositories({
        credential: { username: dec.metadata.username, secret: dec.secret },
        page: request.query.page,
        perPage: request.query.perPage,
        ...(request.query.search ? { search: request.query.search } : {}),
        ...(request.query.apiBaseUrl ? { apiBaseUrl: request.query.apiBaseUrl } : {}),
        ...(ctx.gitFetchImpl ? { fetchImpl: ctx.gitFetchImpl } : {}),
        ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
      });
      ctx.dbContext.repos.gitCredentials.touchLastUsed(dec.metadata.id);
      return res;
    },
  );

  typed.get(
    '/api/v1/git/credentials/:id/branches',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'List remote branches for a repository using a stored Git credential',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          owner: z.string().trim().min(1).max(200),
          name: z.string().trim().min(1).max(200),
          apiBaseUrl: z.string().max(512).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                name: z.string(),
                commitSha: z.string().nullable(),
                isProtected: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const dec = ctx.dbContext.repos.gitCredentials.getDecryptedSecret(request.params.id);
      const adapter = getAutomationProviderAdapter(dec.metadata.provider);
      if (!adapter) {
        throw new CapabilityError(
          'git_provider_api',
          `Provider '${dec.metadata.provider}' does not support branch listing.`,
        );
      }
      const items = await adapter.listBranches({
        credential: { username: dec.metadata.username, secret: dec.secret },
        owner: request.query.owner,
        name: request.query.name,
        ...(request.query.apiBaseUrl ? { apiBaseUrl: request.query.apiBaseUrl } : {}),
        ...(ctx.gitFetchImpl ? { fetchImpl: ctx.gitFetchImpl } : {}),
        ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
      });
      ctx.dbContext.repos.gitCredentials.touchLastUsed(dec.metadata.id);
      return { items };
    },
  );

  typed.get(
    '/api/v1/apps/:id/repository/branches',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'List remote branches for the repository connected to an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            source: z.enum(['api', 'git_ls_remote']),
            items: z.array(
              z.object({
                name: z.string(),
                commitSha: z.string().nullable(),
                isProtected: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const repo = ctx.dbContext.repos.repositories.findByApplicationId(request.params.id);
      if (!repo) throw new NotFoundError('Repository', request.params.id);

      const adapter = getAutomationProviderAdapter(repo.provider);
      if (adapter && repo.credentialId && repo.owner && repo.name) {
        try {
          const dec = ctx.dbContext.repos.gitCredentials.getDecryptedSecret(repo.credentialId);
          const items = await adapter.listBranches({
            credential: { username: dec.metadata.username, secret: dec.secret },
            owner: repo.owner,
            name: repo.name,
            ...(repo.apiBaseUrl ? { apiBaseUrl: repo.apiBaseUrl } : {}),
            ...(ctx.gitFetchImpl ? { fetchImpl: ctx.gitFetchImpl } : {}),
            ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
          });
          ctx.dbContext.repos.gitCredentials.touchLastUsed(dec.metadata.id);
          return { source: 'api' as const, items };
        } catch {
          // Fall back to git ls-remote below if API scope omits branch listing.
        }
      }

      let credential: { username?: string; token: string } | undefined;
      if (repo.credentialId) {
        const dec = ctx.dbContext.repos.gitCredentials.getDecryptedSecret(repo.credentialId);
        credential = {
          ...(dec.metadata.username ? { username: dec.metadata.username } : {}),
          token: dec.secret,
        };
      }
      const remote = await verifyRemoteAccess({
        remoteUrl: repo.remoteUrl,
        ...(credential ? { credential } : {}),
        ...(ctx.gitDnsResolver ? { dnsResolver: ctx.gitDnsResolver } : {}),
      });
      return {
        source: 'git_ls_remote' as const,
        items: remote.branches.map((name) => ({
          name,
          commitSha: null,
          isProtected: false,
        })),
      };
    },
  );

  // ---- Webhook secret/token management & delivery history ----

  typed.post(
    '/api/v1/apps/:id/repository/webhook/rotate-secret',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Generate or rotate the encrypted webhook signing secret (returned once)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            webhookSecret: z.string(),
            webhookPath: z.string(),
            provider: GitProviderEnum,
          }),
        },
      },
    },
    async (request) => {
      const repo = ctx.dbContext.repos.repositories.findByApplicationId(request.params.id);
      if (!repo) throw new NotFoundError('Repository', request.params.id);

      const secret = crypto.randomBytes(32).toString('hex');
      const updated = ctx.dbContext.repos.repositories.setWebhookSecret(repo.id, secret);

      recordAudit(ctx, request, {
        action: 'webhook.secret_rotated',
        resourceType: 'application',
        resourceId: request.params.id,
        summary: `Rotated webhook signing secret for '${repo.provider}' repository.`,
        extraSecrets: [secret],
      });

      return {
        webhookSecret: secret,
        webhookPath: `/api/v1/webhooks/${updated.provider}/${updated.webhookToken}`,
        provider: updated.provider,
      };
    },
  );

  typed.post(
    '/api/v1/apps/:id/repository/webhook/rotate-token',
    {
      preHandler: [guards.requirePermission('apps:write'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Rotate the opaque webhook URL token (invalidating the previous webhook URL)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            webhookToken: z.string(),
            webhookPath: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const repo = ctx.dbContext.repos.repositories.findByApplicationId(request.params.id);
      if (!repo) throw new NotFoundError('Repository', request.params.id);

      const updated = ctx.dbContext.repos.repositories.rotateWebhookToken(repo.id);
      recordAudit(ctx, request, {
        action: 'webhook.token_rotated',
        resourceType: 'application',
        resourceId: request.params.id,
        summary: `Rotated webhook URL token for '${repo.provider}' repository.`,
      });

      return {
        webhookToken: updated.webhookToken,
        webhookPath: `/api/v1/webhooks/${updated.provider}/${updated.webhookToken}`,
      };
    },
  );

  typed.get(
    '/api/v1/apps/:id/webhooks/events',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'List recent webhook deliveries for an application repository',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: PaginationQuerySchema,
        response: {
          200: z.object({
            items: z.array(WebhookEventSchema),
            total: z.number(),
            page: z.number(),
            limit: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const repo = ctx.dbContext.repos.repositories.findByApplicationId(request.params.id);
      if (!repo) {
        return { items: [], total: 0, page: request.query.page, limit: request.query.limit };
      }
      const res = ctx.dbContext.repos.webhooks.listByRepository(repo.id, request.query);
      return { ...res, page: request.query.page, limit: request.query.limit };
    },
  );

  // ---- Pull Request Previews ----

  const decoratePreview = (p: ReturnType<typeof ctx.dbContext.repos.previews.listByApplication>[number]) => {
    const repo = ctx.dbContext.repos.repositories.findByApplicationId(p.applicationId);
    const ingress = ctx.ingressManager?.getStatus();
    const httpBound = Boolean(ingress?.httpBound);
    const httpsEnabled = Boolean(ingress?.httpsEnabled);
    const urlActive = p.status === 'running' && p.hostname !== null && httpBound;
    let routingNote = '';
    if (p.status === 'closed') {
      routingNote = 'Preview closed and cleaned up.';
    } else if (!repo?.previewBaseDomain) {
      routingNote = 'No preview base domain configured; preview runs internally without a public URL.';
    } else if (!p.hostname) {
      routingNote = 'Preview hostname not yet provisioned.';
    } else if (!httpBound) {
      routingNote = 'Ingress proxy is not bound; preview URL is not publicly routed yet.';
    } else if (p.status !== 'running') {
      routingNote = `Preview is ${p.status}.`;
    } else {
      routingNote = httpsEnabled
        ? 'Routed over HTTPS via configured ingress.'
        : `Routed over HTTP on ingress port ${ingress?.httpAddress?.port ?? ''}.`;
    }
    const url = urlActive
      ? `${httpsEnabled ? 'https' : 'http'}://${p.hostname}${
          !httpsEnabled && ingress?.httpAddress?.port && ingress.httpAddress.port !== 80
            ? `:${ingress.httpAddress.port}`
            : ''
        }`
      : null;
    return { ...p, urlActive, url, routingNote };
  };

  typed.get(
    '/api/v1/apps/:id/previews',
    {
      preHandler: [guards.requirePermission('apps:read')],
      schema: {
        tags: ['git'],
        summary: 'List pull request preview deployments for an application',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        querystring: z.object({
          includeClosed: z.coerce.boolean().default(true),
        }),
        response: {
          200: z.object({
            items: z.array(PreviewDeploymentSchema),
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.dbContext.repos.applications.findById(request.params.id)) {
        throw new NotFoundError('Application', request.params.id);
      }
      const items = ctx.dbContext.repos.previews
        .listByApplication(request.params.id, { includeClosed: request.query.includeClosed })
        .map(decoratePreview);
      return { items };
    },
  );

  typed.post(
    '/api/v1/apps/:id/previews/:prNumber/redeploy',
    {
      preHandler: [guards.requirePermission('deployments:create'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Redeploy an existing pull request preview',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          id: z.string().min(1).max(128),
          prNumber: z.coerce.number().int().min(1).max(999_999_999),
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
      const appRecord = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!appRecord) throw new NotFoundError('Application', request.params.id);
      if (!ctx.deploymentExecutor) {
        throw new CapabilityError('deployment_engine', 'Deployment engine is not configured.');
      }
      const preview = ctx.dbContext.repos.previews.findByAppAndPr(
        appRecord.id,
        request.params.prNumber,
      );
      if (!preview) {
        throw new NotFoundError('Preview deployment', `PR #${request.params.prNumber}`);
      }
      if (preview.status === 'closed') {
        throw new ConflictError('Closed previews cannot be redeployed; push or reopen the PR.');
      }

      const result = await ctx.deploymentExecutor.triggerDeployment({
        applicationId: appRecord.id,
        environment: 'preview',
        branch: preview.branch,
        ...(preview.commitSha ? { commitSha: preview.commitSha } : {}),
        prNumber: preview.prNumber,
        ...(preview.title ? { previewTitle: preview.title } : {}),
        ...(preview.htmlUrl ? { previewHtmlUrl: preview.htmlUrl } : {}),
        triggeredBy: request.auth!.user.id,
      });

      recordAudit(ctx, request, {
        action: 'preview.redeploy_triggered',
        resourceType: 'application',
        resourceId: appRecord.id,
        summary: `Triggered redeploy of PR #${preview.prNumber} preview for '${appRecord.slug}'.`,
      });

      return reply.status(202).send(result);
    },
  );

  typed.delete(
    '/api/v1/apps/:id/previews/:prNumber',
    {
      preHandler: [guards.requirePermission('deployments:cancel'), guards.requireCsrf],
      schema: {
        tags: ['git'],
        summary: 'Stop and clean up a pull request preview deployment',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({
          id: z.string().min(1).max(128),
          prNumber: z.coerce.number().int().min(1).max(999_999_999),
        }),
        response: {
          200: z.object({
            cleaned: z.boolean(),
            processStopped: z.boolean(),
            releaseRemoved: z.boolean(),
            removedDomains: z.array(z.string()),
          }),
        },
      },
    },
    async (request) => {
      const appRecord = ctx.dbContext.repos.applications.findById(request.params.id);
      if (!appRecord) throw new NotFoundError('Application', request.params.id);

      let result: {
        cleaned: boolean;
        processStopped: boolean;
        releaseRemoved: boolean;
        removedDomains: string[];
      };
      if (ctx.gitAutomation) {
        result = await ctx.gitAutomation.cleanupPreview(appRecord.id, request.params.prNumber);
      } else if (ctx.deploymentExecutor?.cleanupPreview) {
        const exec = await ctx.deploymentExecutor.cleanupPreview(
          appRecord.id,
          request.params.prNumber,
        );
        const removedDomains = ctx.domainManager
          ? ctx.domainManager.cleanupPreviewDomains(appRecord.id, request.params.prNumber)
          : [];
        result = { ...exec, removedDomains };
      } else {
        throw new CapabilityError('deployment_engine', 'Preview cleanup executor is not configured.');
      }

      recordAudit(ctx, request, {
        action: 'preview.cleaned_up',
        resourceType: 'application',
        resourceId: appRecord.id,
        summary: `Cleaned up PR #${request.params.prNumber} preview for '${appRecord.slug}'.`,
        metadata: result,
      });

      return result;
    },
  );
}
