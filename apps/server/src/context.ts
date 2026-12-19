import type { BuildCacheManager } from '@meowdeploy/build-engine';
import type { CertificateManager } from '@meowdeploy/certificate-manager';
import type { DatabaseContext, PublicUser, SessionRecord } from '@meowdeploy/database';
import type { ReleaseInfo } from '@meowdeploy/deployment-engine';
import type { DomainManager } from '@meowdeploy/domain-manager';
import type { IngressProxyServer } from '@meowdeploy/ingress-manager';
import type { LogEntry, Logger } from '@meowdeploy/logging';
import type {
  AgentPingResponse,
  ManagedProcessStatus,
  StartupPersistenceReport,
} from '@meowdeploy/process-manager';
import type { RuntimeManager } from '@meowdeploy/runtime-manager';
import type { KeyManager } from '@meowdeploy/security';
import type { PlatformConfig, PlatformEventMap, TypedEventBus } from '@meowdeploy/shared';

export const SERVER_VERSION = '0.1.0';

export interface AuthContext {
  user: PublicUser;
  session: SessionRecord;
  authMethod: 'cookie' | 'bearer';
}

export interface DeploymentExecutorPort {
  triggerDeployment(input: {
    applicationId: string;
    environment: 'production' | 'preview' | 'development';
    branch?: string;
    commitSha?: string;
    triggeredBy: string;
  }): Promise<{ deploymentId: string; releaseId: string; state: string }>;
  rollbackDeployment(input: {
    deploymentId: string;
    triggeredBy: string;
  }): Promise<{ deploymentId: string; releaseId: string; state: string }>;
  cancelDeployment(input: {
    deploymentId: string;
    triggeredBy: string;
  }): Promise<{ deploymentId: string; state: string }>;
  retryDeployment?(
    deploymentId: string,
    triggeredBy?: string | null,
  ): Promise<{ deploymentId: string; releaseId: string; state: string }>;
  listReleases?(applicationId: string): ReleaseInfo[];
}

export interface SupervisorPort {
  ping(): Promise<AgentPingResponse>;
  listProcesses(): Promise<ManagedProcessStatus[]>;
  getProcessStatus(appId: string): Promise<ManagedProcessStatus | null>;
  stopProcess(appId: string, gracefulTimeoutMs?: number): Promise<ManagedProcessStatus>;
  restartProcess(appId: string, gracefulTimeoutMs?: number): Promise<ManagedProcessStatus>;
  getProcessLogs(appId: string, limit?: number): Promise<LogEntry[]>;
  getStartupCapabilities(): Promise<StartupPersistenceReport>;
}

export interface AuthLockoutPolicy {
  maxAttempts: number;
  lockoutMinutes: number;
}

export interface CreateServerOptions {
  config: PlatformConfig;
  dbContext: DatabaseContext;
  keyManager: KeyManager;
  logger: Logger;
  eventBus: TypedEventBus<PlatformEventMap>;
  /** Optional explicit setup token required for POST /api/v1/auth/setup. */
  setupToken?: string;
  /** File path to remove after successful setup, if a generated token file was used. */
  setupTokenFilePath?: string;
  /** If true, /api/v1/openapi.json is served without authentication. Default: false. */
  exposeOpenApi?: boolean;
  /** Optional Part 6 deployment executor; when absent, deploy/rollback return 501. */
  deploymentExecutor?: DeploymentExecutorPort;
  /** Optional Part 4 process supervisor client; when absent, process control returns 501. */
  supervisor?: SupervisorPort;
  /** Optional Part 5 managed runtime installer/resolver. */
  runtimeManager?: RuntimeManager;
  /** Optional Part 5 build cache manager. */
  buildCache?: BuildCacheManager;
  /** Optional Part 7 user-space ingress proxy server. */
  ingressManager?: IngressProxyServer;
  /** Optional Part 7 domain manager (DNS verification & route building). */
  domainManager?: DomainManager;
  /** Optional Part 7 certificate manager (ACME DNS-01 & expiry monitoring). */
  certificateManager?: CertificateManager;
  /** Optional callback invoked when domain/app/process changes require graceful ingress reload. */
  syncIngressRoutes?: () => Promise<void>;
  /** Override clock for deterministic testing. */
  now?: () => Date;
  /** Account lockout thresholds for failed logins. */
  authLockout?: Partial<AuthLockoutPolicy>;
  /** Interval for checking active WebSocket session validity. Default: 30_000 ms. */
  wsSessionCheckIntervalMs?: number;
  /** Max concurrent WebSocket connections per authenticated user. Default: 10. */
  wsMaxConnectionsPerUser?: number;
}

export interface ServerContext {
  config: PlatformConfig;
  dbContext: DatabaseContext;
  keyManager: KeyManager;
  logger: Logger;
  eventBus: TypedEventBus<PlatformEventMap>;
  setupToken: string | undefined;
  setupTokenFilePath: string | undefined;
  exposeOpenApi: boolean;
  deploymentExecutor: DeploymentExecutorPort | undefined;
  supervisor: SupervisorPort | undefined;
  runtimeManager: RuntimeManager | undefined;
  buildCache: BuildCacheManager | undefined;
  ingressManager: IngressProxyServer | undefined;
  domainManager: DomainManager | undefined;
  certificateManager: CertificateManager | undefined;
  syncIngressRoutes: (() => Promise<void>) | undefined;
  now: () => Date;
  authLockout: AuthLockoutPolicy;
  wsSessionCheckIntervalMs: number;
  wsMaxConnectionsPerUser: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
    requestId: string;
  }
}
