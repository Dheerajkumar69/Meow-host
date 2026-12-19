import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseContext, DomainRecord, PreviewDeploymentRecord } from '@meowdeploy/database';
import type { IngressRoute } from '@meowdeploy/ingress-manager';
import { generateOpaqueToken } from '@meowdeploy/security';
import {
  getAppPaths,
  NotFoundError,
  type EnvEnvironment,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';
import {
  verifyDomainDns,
  type DnsResolver,
  type DomainDnsVerificationResult,
} from './dns-verifier.js';
import { buildPreviewHostname, validateAndNormalizeHostname } from './validation.js';

export interface DomainManagerOptions {
  homeDir: string;
  dbContext: DatabaseContext;
  eventBus?: TypedEventBus<PlatformEventMap>;
  ingressPort?: number;
  expectedServerIps?: readonly string[];
  resolver?: DnsResolver;
  onRoutesChanged?: (routes: IngressRoute[]) => void | Promise<void>;
  now?: () => Date;
}

export class DomainManager {
  private readonly homeDir: string;
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap> | undefined;
  private readonly ingressPort: number;
  private readonly expectedServerIps: readonly string[] | undefined;
  private readonly resolver: DnsResolver | undefined;
  private readonly onRoutesChanged:
    | ((routes: IngressRoute[]) => void | Promise<void>)
    | undefined;
  private readonly now: () => Date;

  constructor(options: DomainManagerOptions) {
    this.homeDir = options.homeDir;
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.ingressPort = options.ingressPort ?? 8080;
    this.expectedServerIps = options.expectedServerIps;
    this.resolver = options.resolver;
    this.onRoutesChanged = options.onRoutesChanged;
    this.now = options.now ?? (() => new Date());
  }

  public addDomain(input: {
    applicationId: string;
    hostname: string;
    environment?: EnvEnvironment;
    isPrimary?: boolean;
  }): DomainRecord {
    const app = this.dbContext.repos.applications.findById(input.applicationId);
    if (!app) {
      throw new NotFoundError('Application', input.applicationId);
    }

    const validated = validateAndNormalizeHostname(input.hostname);
    const verificationToken = `md-verify-${generateOpaqueToken(16)}`;

    let domain = this.dbContext.repos.domains.create({
      applicationId: app.id,
      hostname: validated.hostname,
      environment: input.environment ?? 'production',
      isPrimary: false,
      isWildcard: validated.isWildcard,
      verificationToken,
    });

    if (input.isPrimary) {
      domain = this.dbContext.repos.domains.setPrimary(domain.id);
    }

    this.emitStatusChanged(domain);
    return domain;
  }

  public removeDomain(domainId: string): DomainRecord {
    const existing = this.dbContext.repos.domains.findById(domainId);
    if (!existing) throw new NotFoundError('Domain', domainId);
    this.dbContext.repos.domains.delete(domainId);
    return existing;
  }

  public setPrimaryDomain(domainId: string): DomainRecord {
    const updated = this.dbContext.repos.domains.setPrimary(domainId);
    this.emitStatusChanged(updated);
    return updated;
  }

  public createPreviewDomain(input: {
    applicationId: string;
    prNumber: number;
    baseDomain: string;
  }): DomainRecord {
    const app = this.dbContext.repos.applications.findById(input.applicationId);
    if (!app) throw new NotFoundError('Application', input.applicationId);

    const hostname = buildPreviewHostname(app.slug, input.prNumber, input.baseDomain);
    const existing = this.dbContext.repos.domains.findByHostname(hostname);
    if (existing && existing.applicationId === app.id && existing.environment === 'preview') {
      return existing;
    }
    return this.addDomain({
      applicationId: app.id,
      hostname,
      environment: 'preview',
      isPrimary: false,
    });
  }

  public cleanupPreviewDomains(applicationId: string, prNumber: number): string[] {
    const app = this.dbContext.repos.applications.findById(applicationId);
    if (!app) throw new NotFoundError('Application', applicationId);

    const prefix = `pr-${prNumber}-`;
    const previewDomains = this.dbContext.repos.domains.listByApplicationAndEnvironment(
      applicationId,
      'preview',
    );
    const removed: string[] = [];
    for (const dom of previewDomains) {
      if (dom.hostname.startsWith(prefix)) {
        this.dbContext.repos.domains.delete(dom.id);
        removed.push(dom.hostname);
      }
    }
    return removed;
  }

  public async verifyDomain(domainId: string): Promise<{
    domain: DomainRecord;
    verification: DomainDnsVerificationResult;
  }> {
    const existing = this.dbContext.repos.domains.findById(domainId);
    if (!existing) throw new NotFoundError('Domain', domainId);

    const verification = await verifyDomainDns({
      hostname: existing.hostname,
      verificationToken: existing.verificationToken,
      ingressPort: this.ingressPort,
      ...(this.expectedServerIps ? { expectedServerIps: this.expectedServerIps } : {}),
      ...(this.resolver ? { resolver: this.resolver } : {}),
    });

    const updated = this.dbContext.repos.domains.updateStatus(domainId, {
      dnsStatus: verification.dnsStatus,
      lastCheckedAt: verification.checkedAt,
    });

    if (
      updated.dnsStatus !== existing.dnsStatus ||
      updated.routingStatus !== existing.routingStatus
    ) {
      this.emitStatusChanged(updated);
    }

    return { domain: updated, verification };
  }

  public buildIngressRoutes(): {
    routes: IngressRoute[];
    domainStatusTargets: Map<string, DomainRecord['routingStatus']>;
  } {
    const domains = this.dbContext.repos.domains.listAll();
    const activePreviews = this.dbContext.repos.previews.listActive();
    const previewByDomainId = new Map<string, PreviewDeploymentRecord>();
    const previewByHostname = new Map<string, PreviewDeploymentRecord>();
    for (const preview of activePreviews) {
      if (preview.domainId) previewByDomainId.set(preview.domainId, preview);
      if (preview.hostname) previewByHostname.set(preview.hostname.toLowerCase(), preview);
    }

    const routes: IngressRoute[] = [];
    const domainStatusTargets = new Map<string, DomainRecord['routingStatus']>();

    for (const domain of domains) {
      const app = this.dbContext.repos.applications.findById(domain.applicationId);
      if (!app) {
        domainStatusTargets.set(domain.id, 'error');
        continue;
      }

      if (app.type === 'worker') {
        // Background workers do not expose HTTP ingress routes.
        domainStatusTargets.set(domain.id, 'inactive');
        continue;
      }

      // Preview domains route strictly to their isolated preview release / port (never production current!).
      if (domain.environment === 'preview') {
        const preview =
          previewByDomainId.get(domain.id) ??
          previewByHostname.get(domain.hostname.toLowerCase()) ??
          null;
        if (!preview) {
          domainStatusTargets.set(domain.id, 'inactive');
          continue;
        }
        if (preview.status === 'building') {
          domainStatusTargets.set(domain.id, 'pending');
          continue;
        }
        if (preview.status !== 'running') {
          domainStatusTargets.set(domain.id, 'inactive');
          continue;
        }

        if (app.type === 'static') {
          const appPaths = getAppPaths(this.homeDir, app.id);
          const releaseDir = preview.releaseId
            ? path.join(appPaths.releases, preview.releaseId)
            : null;
          if (releaseDir && fs.existsSync(releaseDir)) {
            routes.push({
              id: `dom:${domain.id}`,
              domainId: domain.id,
              applicationId: app.id,
              hostname: domain.hostname,
              isWildcard: domain.isWildcard,
              kind: 'static',
              staticConfig: {
                rootDir: releaseDir,
                allowedBaseDir: appPaths.releases,
                spaFallback: true,
              },
            });
            domainStatusTargets.set(domain.id, 'active');
          } else {
            domainStatusTargets.set(domain.id, 'error');
          }
          continue;
        }

        if (preview.internalPort !== null) {
          routes.push({
            id: `dom:${domain.id}`,
            domainId: domain.id,
            applicationId: app.id,
            hostname: domain.hostname,
            isWildcard: domain.isWildcard,
            kind: 'proxy',
            targets: [{ host: '127.0.0.1', port: preview.internalPort }],
          });
          domainStatusTargets.set(domain.id, 'active');
        } else {
          domainStatusTargets.set(domain.id, 'pending');
        }
        continue;
      }

      if (app.type === 'static') {
        const appPaths = getAppPaths(this.homeDir, app.id);
        if (app.currentReleaseId && fs.existsSync(appPaths.current)) {
          routes.push({
            id: `dom:${domain.id}`,
            domainId: domain.id,
            applicationId: app.id,
            hostname: domain.hostname,
            isWildcard: domain.isWildcard,
            kind: 'static',
            staticConfig: {
              rootDir: appPaths.current,
              allowedBaseDir: appPaths.root,
              spaFallback: true,
            },
          });
          domainStatusTargets.set(domain.id, 'active');
        } else {
          domainStatusTargets.set(domain.id, 'pending');
        }
        continue;
      }

      // Server application: requires an actively allocated 'app' port.
      const portAlloc = this.dbContext.repos.ports.findActiveByApplication(app.id, 'app');
      if (portAlloc && app.status !== 'stopped' && app.status !== 'failed') {
        routes.push({
          id: `dom:${domain.id}`,
          domainId: domain.id,
          applicationId: app.id,
          hostname: domain.hostname,
          isWildcard: domain.isWildcard,
          kind: 'proxy',
          targets: [{ host: portAlloc.host, port: portAlloc.port }],
        });
        domainStatusTargets.set(domain.id, 'active');
      } else if (app.status === 'stopped') {
        domainStatusTargets.set(domain.id, 'inactive');
      } else if (app.status === 'failed') {
        domainStatusTargets.set(domain.id, 'error');
      } else {
        domainStatusTargets.set(domain.id, 'pending');
      }
    }

    return { routes, domainStatusTargets };
  }

  public async syncRoutes(ingressBound = true): Promise<{
    routeCount: number;
    staticRouteCount: number;
    proxyRouteCount: number;
    updatedDomains: number;
  }> {
    const { routes, domainStatusTargets } = this.buildIngressRoutes();

    if (this.onRoutesChanged) {
      await this.onRoutesChanged(routes);
    }

    const nowIso = this.now().toISOString();
    let updatedDomains = 0;

    for (const [domainId, targetStatus] of domainStatusTargets) {
      const existing = this.dbContext.repos.domains.findById(domainId);
      if (!existing) continue;
      // Never mark a route active when ingress itself is not bound.
      const honestStatus: DomainRecord['routingStatus'] =
        !ingressBound && targetStatus === 'active' ? 'inactive' : targetStatus;

      if (existing.routingStatus !== honestStatus) {
        const updated = this.dbContext.repos.domains.updateStatus(domainId, {
          routingStatus: honestStatus,
          lastCheckedAt: nowIso,
        });
        this.emitStatusChanged(updated);
        updatedDomains += 1;
      }
    }

    const staticRouteCount = routes.filter((r) => r.kind === 'static').length;
    return {
      routeCount: routes.length,
      staticRouteCount,
      proxyRouteCount: routes.length - staticRouteCount,
      updatedDomains,
    };
  }

  private emitStatusChanged(domain: DomainRecord): void {
    this.eventBus?.emit('domain.status_changed', {
      domainId: domain.id,
      hostname: domain.hostname,
      dnsStatus: domain.dnsStatus,
      routingStatus: domain.routingStatus,
      timestamp: this.now().toISOString(),
    });
  }
}
