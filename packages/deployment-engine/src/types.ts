import type { BuildCacheManager } from '@meowdeploy/build-engine';
import type { DatabaseContext } from '@meowdeploy/database';
import type { Logger } from '@meowdeploy/logging';
import type {
  ManagedProcessSpec,
  ManagedProcessStatus,
  ProcessSupervisor,
} from '@meowdeploy/process-manager';
import type { RuntimeManager } from '@meowdeploy/runtime-manager';
import type {
  EnvEnvironment,
  PlatformEventMap,
  RestartPolicy,
  TypedEventBus,
} from '@meowdeploy/shared';

export interface RuntimeSupervisorAdapter {
  startProcess(spec: ManagedProcessSpec): Promise<ManagedProcessStatus>;
  stopProcess(processKey: string, gracefulTimeoutMs?: number): Promise<ManagedProcessStatus>;
  forceKillProcess(processKey: string): Promise<ManagedProcessStatus>;
  promoteCandidate(
    appId: string,
    candidateKey: string,
    options?: {
      gracefulTimeoutMs?: number;
      restartPolicy?: RestartPolicy;
      maxRestarts?: number;
    },
  ): Promise<{ active: ManagedProcessStatus; previousStopped: ManagedProcessStatus | null }>;
  getProcessStatus(processKey: string): Promise<ManagedProcessStatus | null>;
}

export function createInProcessSupervisorAdapter(
  supervisor: ProcessSupervisor,
): RuntimeSupervisorAdapter {
  return {
    startProcess: (spec) => supervisor.start(spec),
    stopProcess: (key, timeoutMs) =>
      supervisor.stop(key, timeoutMs !== undefined ? { gracefulTimeoutMs: timeoutMs } : undefined),
    forceKillProcess: (key) => supervisor.forceKill(key),
    promoteCandidate: (appId, candidateKey, options) =>
      supervisor.promoteCandidate(appId, candidateKey, options),
    getProcessStatus: async (key) => supervisor.getStatus(key),
  };
}

export interface TriggerDeploymentInput {
  applicationId: string;
  environment?: EnvEnvironment;
  branch?: string;
  commitSha?: string;
  commitMessage?: string;
  authorName?: string;
  prNumber?: number;
  previewTitle?: string;
  previewHtmlUrl?: string;
  triggeredBy?: string | null;
  sourceType?: 'git' | 'archive' | 'cli';
  /** Internal/CLI/testing override for an already-fetched/extracted local source directory. */
  localSourceDir?: string;
  /** Internal/testing flags passed to git-provider when fetching over loopback HTTP. */
  gitOptions?: {
    allowInsecureHttp?: boolean;
    allowPrivateHosts?: boolean;
    tempBaseDir?: string;
  };
}

export interface RollbackDeploymentInput {
  deploymentId: string;
  triggeredBy?: string | null;
}

export interface CancelDeploymentInput {
  deploymentId: string;
  triggeredBy?: string | null;
}

export interface ReleaseInfo {
  releaseId: string;
  deploymentId: string | null;
  isCurrent: boolean;
  existsOnDisk: boolean;
  canRollback: boolean;
  state: string | null;
  sourceType: string | null;
  commitSha: string | null;
  branch: string | null;
  builtAt: string | null;
  createdAt: string | null;
}

export interface RecoverySummary {
  markedFailed: string[];
  finalizedReady: string[];
  candidatePortsReleased: number;
}

export interface DeploymentStateHookPayload {
  deploymentId: string;
  applicationId: string;
  state: string;
  environment: EnvEnvironment;
  commitSha: string | null;
  branch: string | null;
  prNumber: number | null;
  errorMessage: string | null;
}

export interface DeploymentEngineOptions {
  homeDir: string;
  dbContext: DatabaseContext;
  eventBus: TypedEventBus<PlatformEventMap>;
  logger: Logger;
  supervisor?: RuntimeSupervisorAdapter;
  runtimeManager?: RuntimeManager;
  buildCache?: BuildCacheManager;
  maxConcurrency?: number;
  buildTimeoutMs?: number;
  maxLogBytes?: number;
  deploymentRetentionCount?: number;
  gracefulStopTimeoutMs?: number;
  /** Default poll interval during candidate health verification when faster override is desired in tests. */
  healthCheckPollOverrideMs?: number;
  /** Max time to wait for a candidate to pass health checks before failing deployment. */
  candidateHealthTimeoutMs?: number;
  /** Optional hook fired after a release is committed READY (e.g., to reload ingress routes). */
  onReleasePromoted?: (appId: string, releaseId: string) => void | Promise<void>;
  /** Optional hook fired on deployment state transitions (e.g., commit status reporting). */
  onDeploymentStateChanged?: (payload: DeploymentStateHookPayload) => void | Promise<void>;
  /** Optional hook fired when a PR preview deployment changes status (e.g., domain provisioning / ingress reload). */
  onPreviewChanged?: (appId: string, prNumber: number, status: string) => void | Promise<void>;
  now?: () => Date;
}
