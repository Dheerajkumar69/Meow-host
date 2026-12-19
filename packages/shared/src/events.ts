import type { DeploymentState } from './deployment-state.js';

export interface PlatformEventMap {
  'deployment.state_changed': {
    deploymentId: string;
    appId: string;
    from: DeploymentState;
    to: DeploymentState;
    reason?: string;
    timestamp: string;
  };
  'deployment.log': {
    deploymentId: string;
    appId: string;
    stream: 'stdout' | 'stderr' | 'system';
    line: string;
    timestamp: string;
  };
  'process.state_changed': {
    appId: string;
    pid: number | null;
    status: 'starting' | 'running' | 'stopping' | 'stopped' | 'crashed';
    exitCode?: number | null;
    timestamp: string;
  };
  'process.health_changed': {
    appId: string;
    healthy: boolean;
    message?: string;
    timestamp: string;
  };
  'audit.recorded': {
    action: string;
    actorId: string | null;
    resourceType: string;
    resourceId?: string;
    timestamp: string;
  };
  'ingress.reloaded': {
    routeCount: number;
    staticRouteCount: number;
    timestamp: string;
  };
  'domain.status_changed': {
    domainId: string;
    hostname: string;
    dnsStatus: 'pending' | 'verified' | 'failed';
    routingStatus: 'pending' | 'active' | 'inactive' | 'error';
    timestamp: string;
  };
  'certificate.status_changed': {
    certificateId: string;
    domainId: string;
    hostname: string;
    status: 'pending' | 'active' | 'expiring' | 'expired' | 'failed';
    expiresAt: string | null;
    error?: string;
    timestamp: string;
  };
  'certificate.expiring': {
    certificateId: string;
    domainId: string;
    hostname: string;
    expiresAt: string;
    daysRemaining: number;
    timestamp: string;
  };
  'webhook.received': {
    webhookEventId: string;
    provider: 'github' | 'gitlab' | 'bitbucket' | 'generic';
    repositoryId: string | null;
    applicationId: string | null;
    eventType: string;
    status: 'received' | 'processed' | 'ignored' | 'rejected' | 'failed';
    timestamp: string;
  };
  'preview.updated': {
    previewId: string;
    applicationId: string;
    prNumber: number;
    status: 'building' | 'running' | 'failed' | 'stopped' | 'cleaning_up' | 'closed';
    hostname: string | null;
    deploymentId: string | null;
    timestamp: string;
  };
  'job.execution_changed': {
    jobId: string;
    executionId: string;
    applicationId: string | null;
    status: 'running' | 'succeeded' | 'failed' | 'timed_out' | 'skipped';
    exitCode: number | null;
    durationMs: number | null;
    timestamp: string;
  };
  'metrics.updated': {
    scope: 'host' | 'app';
    applicationId: string | null;
    cpuPercent: number | null;
    memoryRssBytes: number | null;
    diskUsedPercent: number | null;
    timestamp: string;
  };
  'service.status_changed': {
    serviceId: string;
    applicationId: string | null;
    engine: 'sqlite' | 'postgres' | 'redis' | 'external';
    status: 'stopped' | 'starting' | 'running' | 'failed' | 'unsupported';
    lastHealthStatus: string | null;
    timestamp: string;
  };
  'alert.triggered': {
    eventType: string;
    severity: 'info' | 'warning' | 'critical';
    summary: string;
    resourceId: string | null;
    timestamp: string;
  };
  'backup.status_changed': {
    backupId: string;
    kind: 'database' | 'volume' | 'full';
    status: 'creating' | 'verified' | 'failed' | 'restored';
    sizeBytes: number;
    error?: string;
    timestamp: string;
  };
}

export type PlatformEventName = keyof PlatformEventMap;
export type PlatformEventHandler<K extends PlatformEventName> = (
  payload: PlatformEventMap[K],
) => void | Promise<void>;

export class TypedEventBus<Events extends object = PlatformEventMap> {
  private readonly listeners = new Map<
    keyof Events,
    Set<(payload: unknown) => void | Promise<void>>
  >();
  private readonly onError: ((event: keyof Events, error: unknown) => void) | undefined;

  constructor(options?: { onError?: (event: keyof Events, error: unknown) => void }) {
    this.onError = options?.onError;
  }

  public on<K extends keyof Events>(
    event: K,
    handler: (payload: Events[K]) => void | Promise<void>,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = handler as (payload: unknown) => void | Promise<void>;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
      if (set && set.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  public once<K extends keyof Events>(
    event: K,
    handler: (payload: Events[K]) => void | Promise<void>,
  ): () => void {
    const unsubscribe = this.on(event, (payload) => {
      unsubscribe();
      return handler(payload);
    });
    return unsubscribe;
  }

  public emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;

    for (const handler of [...set]) {
      try {
        const result = handler(payload);
        if (result instanceof Promise) {
          result.catch((err) => this.onError?.(event, err));
        }
      } catch (err) {
        this.onError?.(event, err);
      }
    }
  }

  public listenerCount<K extends keyof Events>(event: K): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  public removeAllListeners(): void {
    this.listeners.clear();
  }
}
