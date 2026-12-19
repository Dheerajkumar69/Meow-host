import type { FastifyInstance } from 'fastify';
import {
  buildFallbackDeliveryId,
  computePayloadSha256,
  getAutomationProviderAdapter,
  getHeaderValue,
  isMatchingRepositoryIdentity,
  verifyHmacSha256Signature,
  type ParsedWebhookEvent,
} from '@meowdeploy/git-provider';
import {
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  RateLimitError,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit } from '../plugins/auth.js';

const MAX_REJECTED_PER_MINUTE_PER_REPO = 20;
const PUSH_DEDUPE_WINDOW_MS = 2 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export function registerWebhookRoutes(app: FastifyInstance, ctx: ServerContext): void {
  // Encapsulated plugin: raw-body Buffer parser applies ONLY to webhook routes.
  void app.register(async (scoped) => {
    const maxBytes = ctx.config.git.webhookMaxBodyBytes;

    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: maxBytes },
      (_request, body, done) => {
        done(null, body);
      },
    );

    const emitWebhookEvent = (entry: {
      id: string;
      provider: 'github' | 'gitlab' | 'bitbucket' | 'generic';
      repositoryId: string | null;
      applicationId: string | null;
      eventType: string;
      status: 'received' | 'processed' | 'ignored' | 'rejected' | 'failed';
    }) => {
      ctx.eventBus.emit('webhook.received', {
        webhookEventId: entry.id,
        provider: entry.provider,
        repositoryId: entry.repositoryId,
        applicationId: entry.applicationId,
        eventType: entry.eventType,
        status: entry.status,
        timestamp: ctx.now().toISOString(),
      });
    };

    const recordRejectedSafe = (input: {
      provider: 'github' | 'gitlab' | 'bitbucket' | 'generic';
      deliveryId: string;
      eventType: string;
      repositoryId: string;
      applicationId: string;
      payloadSha256: string;
      reason: string;
    }) => {
      const sinceIso = new Date(ctx.now().getTime() - 60_000).toISOString();
      const recentRejected = ctx.dbContext.repos.webhooks.countRecentRejected(
        input.repositoryId,
        sinceIso,
      );
      if (recentRejected >= MAX_REJECTED_PER_MINUTE_PER_REPO) return;
      const recorded = ctx.dbContext.repos.webhooks.recordDelivery({
        provider: input.provider,
        deliveryId: `${input.deliveryId}-${Date.now().toString(36)}`,
        eventType: input.eventType,
        repositoryId: input.repositoryId,
        signatureValid: false,
        status: 'rejected',
        payloadSha256: input.payloadSha256,
        errorMessage: input.reason,
      });
      if (recorded.event) {
        emitWebhookEvent({
          id: recorded.event.id,
          provider: input.provider,
          repositoryId: input.repositoryId,
          applicationId: input.applicationId,
          eventType: input.eventType,
          status: 'rejected',
        });
      }
    };

    scoped.post(
      '/api/v1/webhooks/:provider/:webhookToken',
      {
        schema: { hide: true },
        config: {
          rateLimit: {
            max: ctx.config.git.webhookRateLimitMaxPerMinute,
            timeWindow: '1 minute',
            keyGenerator: (request) => {
              const params = request.params as { webhookToken?: string };
              return `wh:${request.ip}:${params.webhookToken ?? 'unknown'}`;
            },
            errorResponseBuilder: () =>
              new RateLimitError('Too many webhook requests. Please slow down.'),
          },
        },
      },
      async (request, reply) => {
        const params = request.params as { provider?: string; webhookToken?: string };
        const provider = params.provider;
        const webhookToken = params.webhookToken;

        if (
          (provider !== 'github' &&
            provider !== 'gitlab' &&
            provider !== 'bitbucket' &&
            provider !== 'generic') ||
          !webhookToken ||
          !TOKEN_PATTERN.test(webhookToken)
        ) {
          throw new NotFoundError('Webhook endpoint');
        }

        const rawBody = Buffer.isBuffer(request.body)
          ? request.body
          : Buffer.from(typeof request.body === 'string' ? request.body : '');
        if (rawBody.length > maxBytes) {
          throw new ValidationError('Webhook payload exceeds maximum allowed size.');
        }

        const repo = ctx.dbContext.repos.repositories.findByWebhookToken(webhookToken);
        if (!repo || repo.provider !== provider) {
          throw new NotFoundError('Webhook endpoint');
        }

        const payloadSha256 = computePayloadSha256(rawBody);
        const webhookSecret = ctx.dbContext.repos.repositories.getDecryptedWebhookSecret(repo.id);
        if (!webhookSecret) {
          throw new AuthenticationError('Webhook signing secret is not configured for this repository.');
        }

        // 1. Verify cryptographic signature / constant-time token on EXACT raw bytes.
        const adapter = getAutomationProviderAdapter(provider);
        const sigResult = adapter
          ? adapter.verifyWebhookSignature(rawBody, request.headers, webhookSecret)
          : verifyHmacSha256Signature(
              rawBody,
              getHeaderValue(request.headers, 'x-hub-signature-256'),
              webhookSecret,
              'sha256=',
            );

        if (!sigResult.valid) {
          recordRejectedSafe({
            provider,
            deliveryId: buildFallbackDeliveryId(rawBody, 'bad'),
            eventType: getHeaderValue(request.headers, 'x-github-event') ||
              getHeaderValue(request.headers, 'x-gitlab-event') ||
              getHeaderValue(request.headers, 'x-event-key') ||
              'unknown',
            repositoryId: repo.id,
            applicationId: repo.applicationId,
            payloadSha256,
            reason: sigResult.reason,
          });
          recordAudit(ctx, request, {
            action: 'webhook.signature_rejected',
            resourceType: 'application',
            resourceId: repo.applicationId,
            summary: `Rejected ${provider} webhook: ${sigResult.reason}`,
            actorId: null,
            actorRole: null,
          });
          throw new AuthenticationError('Invalid webhook signature.');
        }

        // 2. Parse provider event payload safely.
        let event: ParsedWebhookEvent;
        if (adapter) {
          event = adapter.parseWebhookEvent(rawBody, request.headers);
        } else {
          const deliveryId =
            getHeaderValue(request.headers, 'x-webhook-delivery') ||
            buildFallbackDeliveryId(rawBody, 'gen');
          const eventType = getHeaderValue(request.headers, 'x-webhook-event') || 'unknown';
          // Generic fallback delegates to GitHub-style JSON push parsing when applicable.
          const ghFallback = getAutomationProviderAdapter('github')!;
          event = {
            ...ghFallback.parseWebhookEvent(rawBody, {
              ...request.headers,
              'x-github-event': eventType,
              'x-github-delivery': deliveryId,
            }),
          };
        }

        // 3. Repository identity cross-check (NEVER trust payload repo name as authz).
        if (
          event.kind !== 'ignored' &&
          repo.owner &&
          repo.name &&
          event.repository &&
          !isMatchingRepositoryIdentity(
            { owner: repo.owner, name: repo.name },
            event.repository,
          )
        ) {
          const reason = `Payload repository identity '${event.repository.fullName ?? 'unknown'}' does not match connected repository '${repo.owner}/${repo.name}'.`;
          recordRejectedSafe({
            provider,
            deliveryId: event.deliveryId,
            eventType: event.eventType,
            repositoryId: repo.id,
            applicationId: repo.applicationId,
            payloadSha256,
            reason,
          });
          recordAudit(ctx, request, {
            action: 'webhook.identity_mismatch',
            resourceType: 'application',
            resourceId: repo.applicationId,
            summary: reason,
            actorId: null,
            actorRole: null,
          });
          throw new AuthorizationError('Webhook repository identity mismatch.');
        }

        // 4. Atomic replay protection by (provider, delivery_id).
        const delivery = ctx.dbContext.repos.webhooks.recordDelivery({
          provider,
          deliveryId: event.deliveryId,
          eventType: event.eventType,
          repositoryId: repo.id,
          signatureValid: true,
          status: 'received',
          payloadSha256,
        });
        if (delivery.duplicate || !delivery.event) {
          return reply.status(200).send({ status: 'duplicate', deliveryId: event.deliveryId });
        }

        const finish = (
          status: 'processed' | 'ignored' | 'failed',
          message?: string,
        ) => {
          ctx.dbContext.repos.webhooks.updateStatus(delivery.event!.id, status, message ?? null);
          emitWebhookEvent({
            id: delivery.event!.id,
            provider,
            repositoryId: repo.id,
            applicationId: repo.applicationId,
            eventType: event.eventType,
            status,
          });
        };

        // 5. Handle events.
        if (event.kind === 'ping') {
          finish('processed', 'Ping acknowledged.');
          return reply.status(200).send({ status: 'ok', event: 'ping' });
        }

        if (event.kind === 'ignored') {
          finish('ignored', event.reason);
          return reply.status(200).send({ status: 'ignored', reason: event.reason });
        }

        if (event.kind === 'push') {
          if (event.deleted) {
            finish('ignored', `Branch '${event.branch}' was deleted.`);
            return reply.status(200).send({ status: 'ignored', reason: 'Branch deleted.' });
          }
          if (!repo.autoDeploy) {
            finish('ignored', 'Push-to-deploy is disabled for this repository.');
            return reply.status(200).send({ status: 'ignored', reason: 'autoDeploy disabled.' });
          }
          if (event.branch !== repo.defaultBranch) {
            const reason = `Push to branch '${event.branch}' ignored (tracking '${repo.defaultBranch}').`;
            finish('ignored', reason);
            return reply.status(200).send({ status: 'ignored', reason });
          }

          if (event.commitSha) {
            const sinceIso = new Date(ctx.now().getTime() - PUSH_DEDUPE_WINDOW_MS).toISOString();
            const recent = ctx.dbContext.repos.deployments.findRecentByCommit(
              repo.applicationId,
              'production',
              event.branch,
              event.commitSha,
              sinceIso,
            );
            if (recent) {
              const reason = `Duplicate push for commit ${event.commitSha.slice(0, 12)} skipped (deployment ${recent.id}).`;
              finish('ignored', reason);
              return reply.status(200).send({ status: 'duplicate', deploymentId: recent.id });
            }
          }

          if (!ctx.deploymentExecutor) {
            finish('failed', 'Deployment execution engine is not configured.');
            return reply.status(501).send({ status: 'failed', reason: 'Deployment engine unavailable.' });
          }

          try {
            const dep = await ctx.deploymentExecutor.triggerDeployment({
              applicationId: repo.applicationId,
              environment: 'production',
              branch: event.branch,
              ...(event.commitSha ? { commitSha: event.commitSha } : {}),
              ...(event.commitMessage ? { commitMessage: event.commitMessage } : {}),
              ...(event.authorName ? { authorName: event.authorName } : {}),
              triggeredBy: null,
              sourceType: 'git',
            });
            finish('processed', `Triggered deployment ${dep.deploymentId}.`);
            recordAudit(ctx, request, {
              action: 'webhook.push_deploy_triggered',
              resourceType: 'deployment',
              resourceId: dep.deploymentId,
              summary: `Push webhook triggered deployment for branch '${event.branch}'.`,
              actorId: null,
              actorRole: null,
              metadata: {
                provider,
                branch: event.branch,
                commitSha: event.commitSha || null,
              },
            });
            return reply.status(202).send({
              status: 'triggered',
              deploymentId: dep.deploymentId,
              releaseId: dep.releaseId,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            finish('failed', msg);
            return reply.status(409).send({ status: 'failed', reason: msg });
          }
        }

        // Pull request / merge request event
        if (event.action === 'closed') {
          try {
            const cleaned = ctx.gitAutomation
              ? await ctx.gitAutomation.cleanupPreview(repo.applicationId, event.prNumber)
              : ctx.deploymentExecutor?.cleanupPreview
                ? {
                    ...(await ctx.deploymentExecutor.cleanupPreview(
                      repo.applicationId,
                      event.prNumber,
                    )),
                    removedDomains: ctx.domainManager
                      ? ctx.domainManager.cleanupPreviewDomains(repo.applicationId, event.prNumber)
                      : [],
                  }
                : null;
            finish('processed', `Cleaned up PR #${event.prNumber} preview.`);
            return reply.status(200).send({
              status: 'cleaned_up',
              prNumber: event.prNumber,
              ...(cleaned ? cleaned : {}),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            finish('failed', msg);
            return reply.status(500).send({ status: 'failed', reason: msg });
          }
        }

        if (!repo.previewEnabled) {
          finish('ignored', 'Pull request previews are disabled for this repository.');
          return reply.status(200).send({ status: 'ignored', reason: 'previewEnabled disabled.' });
        }

        if (event.isFork) {
          const reason =
            'Fork pull request auto-build is disabled in unprivileged shared-user mode for security.';
          finish('ignored', reason);
          recordAudit(ctx, request, {
            action: 'webhook.fork_pr_blocked',
            resourceType: 'application',
            resourceId: repo.applicationId,
            summary: `Blocked auto-build for fork PR #${event.prNumber}.`,
            actorId: null,
            actorRole: null,
          });
          return reply.status(200).send({ status: 'ignored', reason });
        }

        if (!ctx.deploymentExecutor) {
          finish('failed', 'Deployment execution engine is not configured.');
          return reply.status(501).send({ status: 'failed', reason: 'Deployment engine unavailable.' });
        }

        try {
          if (ctx.gitAutomation) {
            await ctx.gitAutomation.enforcePreviewLimit(repo.applicationId, event.prNumber);
          }
          const dep = await ctx.deploymentExecutor.triggerDeployment({
            applicationId: repo.applicationId,
            environment: 'preview',
            branch: event.branch,
            ...(event.headSha ? { commitSha: event.headSha } : {}),
            prNumber: event.prNumber,
            ...(event.title ? { previewTitle: event.title } : {}),
            ...(event.authorName ? { authorName: event.authorName } : {}),
            ...(event.htmlUrl ? { previewHtmlUrl: event.htmlUrl } : {}),
            triggeredBy: null,
            sourceType: 'git',
          });
          finish('processed', `Triggered PR #${event.prNumber} preview deployment ${dep.deploymentId}.`);
          return reply.status(202).send({
            status: 'triggered',
            prNumber: event.prNumber,
            deploymentId: dep.deploymentId,
            releaseId: dep.releaseId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          finish('failed', msg);
          return reply.status(409).send({ status: 'failed', reason: msg });
        }
      },
    );
  });
}
