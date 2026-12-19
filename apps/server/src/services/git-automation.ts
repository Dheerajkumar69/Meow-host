import type { DatabaseContext, PreviewDeploymentRecord } from '@meowdeploy/database';
import type { DeploymentStateHookPayload } from '@meowdeploy/deployment-engine';
import type { DomainManager } from '@meowdeploy/domain-manager';
import {
  getAutomationProviderAdapter,
  type CommitStatusState,
} from '@meowdeploy/git-provider';
import type { IngressProxyServer } from '@meowdeploy/ingress-manager';
import type { Logger } from '@meowdeploy/logging';
import type { DnsResolverFn } from '@meowdeploy/security';
import type { PlatformEventMap, TypedEventBus } from '@meowdeploy/shared';

export interface GitAutomationServiceOptions {
  dbContext: DatabaseContext;
  eventBus: TypedEventBus<PlatformEventMap>;
  logger: Logger;
  domainManager?: DomainManager;
  ingressManager?: IngressProxyServer;
  syncIngressRoutes?: () => Promise<void>;
  cleanupPreviewExecutor?: (
    applicationId: string,
    prNumber: number,
  ) => Promise<{ cleaned: boolean; processStopped: boolean; releaseRemoved: boolean }>;
  closedPreviewRetentionHours?: number;
  webhookRetentionDays?: number;
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
  now?: () => Date;
}

function mapDeploymentStateToCommitStatus(
  state: string,
): { status: CommitStatusState; description: string } | null {
  switch (state) {
    case 'QUEUED':
    case 'FETCHING_SOURCE':
      return { status: 'pending', description: 'Deployment queued — fetching source…' };
    case 'BUILDING':
      return { status: 'pending', description: 'Building release…' };
    case 'STARTING_CANDIDATE':
    case 'HEALTH_CHECK':
    case 'PROMOTING':
      return { status: 'pending', description: 'Verifying release health…' };
    case 'READY':
      return { status: 'success', description: 'Deployment is live and healthy.' };
    case 'FAILED':
      return { status: 'failure', description: 'Deployment failed.' };
    case 'CANCELLED':
      return { status: 'error', description: 'Deployment was cancelled.' };
    default:
      return null;
  }
}

export class GitAutomationService {
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap>;
  private readonly logger: Logger;
  private readonly domainManager: DomainManager | undefined;
  private readonly ingressManager: IngressProxyServer | undefined;
  private readonly syncIngressRoutes: (() => Promise<void>) | undefined;
  private readonly cleanupPreviewExecutor:
    | ((
        applicationId: string,
        prNumber: number,
      ) => Promise<{ cleaned: boolean; processStopped: boolean; releaseRemoved: boolean }>)
    | undefined;
  private readonly closedPreviewRetentionHours: number;
  private readonly webhookRetentionDays: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly dnsResolver: DnsResolverFn | undefined;
  private readonly now: () => Date;
  private reaperTimer: NodeJS.Timeout | null = null;

  constructor(options: GitAutomationServiceOptions) {
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.logger = options.logger.child('git-automation');
    this.domainManager = options.domainManager;
    this.ingressManager = options.ingressManager;
    this.syncIngressRoutes = options.syncIngressRoutes;
    this.cleanupPreviewExecutor = options.cleanupPreviewExecutor;
    this.closedPreviewRetentionHours = Math.max(1, options.closedPreviewRetentionHours ?? 24);
    this.webhookRetentionDays = Math.max(1, options.webhookRetentionDays ?? 30);
    this.fetchImpl = options.fetchImpl;
    this.dnsResolver = options.dnsResolver;
    this.now = options.now ?? (() => new Date());
  }

  public startReaper(intervalMs = 60 * 60 * 1000): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      this.runMaintenancePrune();
    }, intervalMs);
    this.reaperTimer.unref();
  }

  public stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  public runMaintenancePrune(): { previewsPruned: number; webhooksPruned: number } {
    const nowMs = this.now().getTime();
    const previewCutoff = new Date(
      nowMs - this.closedPreviewRetentionHours * 60 * 60 * 1000,
    ).toISOString();
    const webhookCutoff = new Date(
      nowMs - this.webhookRetentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const previewsPruned = this.dbContext.repos.previews.pruneClosedBefore(previewCutoff);
    const webhooksPruned = this.dbContext.repos.webhooks.pruneOldEvents(webhookCutoff);
    if (previewsPruned > 0 || webhooksPruned > 0) {
      this.logger.info('git_automation.pruned', { previewsPruned, webhooksPruned });
    }
    return { previewsPruned, webhooksPruned };
  }

  public emitPreviewUpdated(preview: PreviewDeploymentRecord): void {
    this.eventBus.emit('preview.updated', {
      previewId: preview.id,
      applicationId: preview.applicationId,
      prNumber: preview.prNumber,
      status: preview.status,
      hostname: preview.hostname,
      deploymentId: preview.deploymentId,
      timestamp: this.now().toISOString(),
    });
  }

  /**
   * Provisions or updates a preview domain ONLY when `previewBaseDomain` is configured.
   * Honestly reports whether ingress routing is actually bound.
   */
  public async handlePreviewChanged(
    appId: string,
    prNumber: number,
    status: string,
  ): Promise<void> {
    const preview = this.dbContext.repos.previews.findByAppAndPr(appId, prNumber);
    if (!preview) return;

    const repo = this.dbContext.repos.repositories.findByApplicationId(appId);
    if (status === 'closed') {
      if (this.domainManager) {
        const removed = this.domainManager.cleanupPreviewDomains(appId, prNumber);
        if (removed.length > 0) {
          this.logger.info('preview.domains_removed', { appId, prNumber, removed });
        }
      }
      if (this.syncIngressRoutes) {
        await this.syncIngressRoutes();
      }
      this.emitPreviewUpdated(preview);
      return;
    }

    if ((status === 'building' || status === 'running') && repo?.previewBaseDomain && this.domainManager) {
      try {
        const dom = this.domainManager.createPreviewDomain({
          applicationId: appId,
          prNumber,
          baseDomain: repo.previewBaseDomain,
        });
        const updated = this.dbContext.repos.previews.markStatus(preview.id, preview.status, {
          domainId: dom.id,
          hostname: dom.hostname,
        });
        if (this.syncIngressRoutes) {
          await this.syncIngressRoutes();
        }
        this.emitPreviewUpdated(updated);
        return;
      } catch (err) {
        this.logger.warn('preview.domain_provision_failed', {
          appId,
          prNumber,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.emitPreviewUpdated(preview);
  }

  public async cleanupPreview(
    appId: string,
    prNumber: number,
  ): Promise<{ cleaned: boolean; processStopped: boolean; releaseRemoved: boolean; removedDomains: string[] }> {
    let execRes = { cleaned: false, processStopped: false, releaseRemoved: false };
    if (this.cleanupPreviewExecutor) {
      execRes = await this.cleanupPreviewExecutor(appId, prNumber);
    } else {
      const preview = this.dbContext.repos.previews.findByAppAndPr(appId, prNumber);
      if (preview) {
        this.dbContext.repos.previews.markStatus(preview.id, 'closed', {
          domainId: null,
          hostname: null,
          internalPort: null,
          releaseId: null,
        });
        execRes.cleaned = true;
      }
    }

    let removedDomains: string[] = [];
    if (this.domainManager) {
      removedDomains = this.domainManager.cleanupPreviewDomains(appId, prNumber);
    }
    if (this.syncIngressRoutes) {
      await this.syncIngressRoutes();
    }
    const updated = this.dbContext.repos.previews.findByAppAndPr(appId, prNumber);
    if (updated) {
      this.emitPreviewUpdated(updated);
    }
    return { ...execRes, removedDomains };
  }

  /**
   * Enforces `repo.maxActivePreviews` by cleaning up the oldest active preview if needed
   * when opening a brand-new PR preview.
   */
  public async enforcePreviewLimit(appId: string, incomingPrNumber: number): Promise<number> {
    const repo = this.dbContext.repos.repositories.findByApplicationId(appId);
    const maxActive = Math.max(1, repo?.maxActivePreviews ?? 5);
    const active = this.dbContext.repos.previews.listActive(appId);
    if (active.some((p) => p.prNumber === incomingPrNumber)) {
      return 0;
    }
    const excess = active.length - (maxActive - 1);
    if (excess <= 0) return 0;

    let cleaned = 0;
    for (const old of active.slice(0, excess)) {
      await this.cleanupPreview(appId, old.prNumber);
      cleaned += 1;
    }
    return cleaned;
  }

  /**
   * Best-effort commit status callback for GitHub, GitLab, and Bitbucket.
   * Never throws or blocks deployment execution.
   */
  public async reportDeploymentStatus(payload: DeploymentStateHookPayload): Promise<void> {
    const mapped = mapDeploymentStateToCommitStatus(payload.state);
    if (!mapped || !payload.commitSha) return;

    const repo = this.dbContext.repos.repositories.findByApplicationId(payload.applicationId);
    if (!repo || !repo.reportCommitStatus || !repo.credentialId || !repo.owner || !repo.name) {
      return;
    }

    const adapter = getAutomationProviderAdapter(repo.provider);
    if (!adapter) return;

    const app = this.dbContext.repos.applications.findById(payload.applicationId);
    if (!app) return;

    let targetUrl: string | null = null;
    if (payload.environment === 'preview' && payload.prNumber !== null) {
      const preview = this.dbContext.repos.previews.findByAppAndPr(
        payload.applicationId,
        payload.prNumber,
      );
      if (preview?.hostname && this.ingressManager?.getStatus().httpBound) {
        const scheme = this.ingressManager.getStatus().httpsEnabled ? 'https' : 'http';
        targetUrl = `${scheme}://${preview.hostname}`;
      }
    }

    try {
      const dec = this.dbContext.repos.gitCredentials.getDecryptedSecret(repo.credentialId);
      const description =
        payload.state === 'FAILED' && payload.errorMessage
          ? `Deployment failed: ${payload.errorMessage}`.slice(0, 140)
          : mapped.description;

      const result = await adapter.reportCommitStatus({
        credential: { username: dec.metadata.username, secret: dec.secret },
        owner: repo.owner,
        name: repo.name,
        commitSha: payload.commitSha,
        state: mapped.status,
        context:
          payload.environment === 'preview'
            ? `meowdeploy/${app.slug}/preview`
            : `meowdeploy/${app.slug}`,
        description,
        targetUrl,
        ...(repo.apiBaseUrl ? { apiBaseUrl: repo.apiBaseUrl } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        ...(this.dnsResolver ? { dnsResolver: this.dnsResolver } : {}),
      });

      if (!result.reported) {
        this.logger.warn('git.commit_status_failed', {
          applicationId: payload.applicationId,
          deploymentId: payload.deploymentId,
          provider: repo.provider,
          error: result.error ?? 'Unknown provider error',
        });
      }
    } catch (err) {
      this.logger.warn('git.commit_status_error', {
        applicationId: payload.applicationId,
        deploymentId: payload.deploymentId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
