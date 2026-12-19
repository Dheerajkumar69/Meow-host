import fs from 'node:fs';
import path from 'node:path';
import {
  BuildEngine,
  RELEASE_MANIFEST_FILENAME,
} from '@meowdeploy/build-engine';
import type {
  ApplicationRecord,
  DatabaseContext,
  DeploymentRecord,
} from '@meowdeploy/database';
import { fetchRepositorySource } from '@meowdeploy/git-provider';
import type { Logger } from '@meowdeploy/logging';
import { runHealthCheck } from '@meowdeploy/process-manager';
import type { RuntimeManager } from '@meowdeploy/runtime-manager';
import {
  assertPathWithinBase,
  CapabilityError,
  ConflictError,
  ensureAppDirectories,
  getAppPaths,
  NotFoundError,
  ValidationError,
  type DeploymentState,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';
import { parseStartCommand } from './command-parse.js';
import {
  promoteReleaseSymlink,
  pruneOldReleases,
  readCurrentReleaseId,
  restoreReleaseSymlink,
} from './symlink.js';
import type {
  CancelDeploymentInput,
  DeploymentEngineOptions,
  DeploymentStateHookPayload,
  RecoverySummary,
  ReleaseInfo,
  RollbackDeploymentInput,
  RuntimeSupervisorAdapter,
  TriggerDeploymentInput,
} from './types.js';

interface QueuedJob {
  kind: 'deploy' | 'rollback';
  deploymentId: string;
  applicationId: string;
  targetKey: string;
  prNumber: number | null;
  input: TriggerDeploymentInput | RollbackDeploymentInput;
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
}

function makeTargetKey(applicationId: string, prNumber: number | null | undefined): string {
  return prNumber !== null && prNumber !== undefined
    ? `preview:${applicationId}:${prNumber}`
    : `app:${applicationId}`;
}

function makePreviewProcessKey(applicationId: string, prNumber: number): string {
  return `preview:${applicationId}:${prNumber}`;
}

function isPreviewDeployment(dep: { environment: string; prNumber: number | null }): boolean {
  return dep.environment === 'preview' && dep.prNumber !== null && dep.prNumber > 0;
}

class CancelledDeploymentError extends Error {
  constructor(message = 'Deployment was cancelled.') {
    super(message);
    this.name = 'CancelledDeploymentError';
  }
}

interface ReleaseManifestShape {
  platform?: string;
  appId?: string;
  releaseId?: string;
  commitSha?: string | null;
  framework?: string;
  appType?: 'static' | 'server' | 'worker';
  runtime?: string;
  runtimeVersion?: string | null;
  outputDirectory?: string | null;
  startCommand?: string[] | string | null;
  builtAt?: string;
}

function readReleaseManifest(releaseDir: string): ReleaseManifestShape | null {
  try {
    const manifestPath = path.join(releaseDir, RELEASE_MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ReleaseManifestShape;
    if (parsed.platform !== 'meowdeploy') return null;
    return parsed;
  } catch {
    return null;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function dirHasFiles(dirPath: string): boolean {
  try {
    return fs.readdirSync(dirPath).some((name) => name !== RELEASE_MANIFEST_FILENAME);
  } catch {
    return false;
  }
}

export class DeploymentEngine {
  private readonly homeDir: string;
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap>;
  private readonly logger: Logger;
  private readonly supervisor: RuntimeSupervisorAdapter | undefined;
  private readonly runtimeManager: RuntimeManager | undefined;
  private readonly buildEngine: BuildEngine;
  private readonly maxConcurrency: number;
  private readonly buildTimeoutMs: number;
  private readonly maxLogBytes: number;
  private readonly deploymentRetentionCount: number;
  private readonly gracefulStopTimeoutMs: number;
  private readonly healthCheckPollOverrideMs: number | undefined;
  private readonly candidateHealthTimeoutMs: number;
  private readonly onReleasePromoted:
    | ((appId: string, releaseId: string) => void | Promise<void>)
    | undefined;
  private readonly onDeploymentStateChanged:
    | ((payload: DeploymentStateHookPayload) => void | Promise<void>)
    | undefined;
  private readonly onPreviewChanged:
    | ((appId: string, prNumber: number, status: string) => void | Promise<void>)
    | undefined;
  private readonly now: () => Date;

  private readonly queue: QueuedJob[] = [];
  private readonly activeJobs = new Map<string, QueuedJob>();
  private readonly activeTargetKeys = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly jobPromises = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(options: DeploymentEngineOptions) {
    this.homeDir = options.homeDir;
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.logger = options.logger.child('deployment-engine');
    this.supervisor = options.supervisor;
    this.runtimeManager = options.runtimeManager;
    this.buildEngine = new BuildEngine({
      homeDir: options.homeDir,
      ...(options.runtimeManager ? { runtimeManager: options.runtimeManager } : {}),
      ...(options.buildCache ? { cacheManager: options.buildCache } : {}),
    });
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 1);
    this.buildTimeoutMs = options.buildTimeoutMs ?? 15 * 60 * 1000;
    this.maxLogBytes = options.maxLogBytes ?? 10 * 1024 * 1024;
    this.deploymentRetentionCount = Math.max(2, options.deploymentRetentionCount ?? 5);
    this.gracefulStopTimeoutMs = options.gracefulStopTimeoutMs ?? 5_000;
    this.healthCheckPollOverrideMs = options.healthCheckPollOverrideMs;
    this.candidateHealthTimeoutMs = options.candidateHealthTimeoutMs ?? 60_000;
    this.onReleasePromoted = options.onReleasePromoted;
    this.onDeploymentStateChanged = options.onDeploymentStateChanged;
    this.onPreviewChanged = options.onPreviewChanged;
    this.now = options.now ?? (() => new Date());
  }

  private appendLog(
    deploymentId: string,
    appId: string,
    stream: 'stdout' | 'stderr' | 'system',
    line: string,
    extraSecrets: readonly string[] = [],
  ): void {
    const rec = this.dbContext.repos.buildLogs.append({
      deploymentId,
      stream,
      line,
      extraSecrets,
    });
    this.eventBus.emit('deployment.log', {
      deploymentId,
      appId,
      stream,
      line: rec.line,
      timestamp: rec.createdAt,
    });
  }

  private transition(
    deploymentId: string,
    appId: string,
    toState: DeploymentState,
    options: {
      reason?: string;
      metadata?: Record<string, unknown>;
      internalPort?: number | null;
      healthCheckResult?: Record<string, unknown> | null;
      errorMessage?: string | null;
      exitCode?: number | null;
    } = {},
  ): DeploymentRecord {
    const before = this.dbContext.repos.deployments.findById(deploymentId);
    const updated = this.dbContext.repos.deployments.transitionState(deploymentId, toState, options);
    this.eventBus.emit('deployment.state_changed', {
      deploymentId,
      appId,
      from: before?.state ?? toState,
      to: toState,
      ...(options.reason ? { reason: options.reason } : {}),
      timestamp: this.now().toISOString(),
    });
    if (this.onDeploymentStateChanged) {
      try {
        const maybe = this.onDeploymentStateChanged({
          deploymentId,
          applicationId: appId,
          state: toState,
          environment: updated.environment,
          commitSha: updated.commitSha,
          branch: updated.branch,
          prNumber: updated.prNumber,
          errorMessage: updated.errorMessage,
        });
        if (maybe instanceof Promise) {
          maybe.catch((err) => {
            this.logger.warn('deployment.state_hook_failed', {
              deploymentId,
              message: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } catch (err) {
        this.logger.warn('deployment.state_hook_failed', {
          deploymentId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return updated;
  }

  private notifyPreviewChanged(appId: string, prNumber: number, status: string): void {
    if (!this.onPreviewChanged) return;
    try {
      const maybe = this.onPreviewChanged(appId, prNumber, status);
      if (maybe instanceof Promise) {
        maybe.catch((err) => {
          this.logger.warn('preview.changed_hook_failed', {
            appId,
            prNumber,
            status,
            message: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (err) {
      this.logger.warn('preview.changed_hook_failed', {
        appId,
        prNumber,
        status,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private ensureTargetNotDeploying(appId: string, prNumber: number | null): void {
    const key = makeTargetKey(appId, prNumber);
    if (this.activeTargetKeys.has(key)) {
      const label = prNumber !== null ? `PR #${prNumber} preview of '${appId}'` : `Application '${appId}'`;
      throw new ConflictError(`${label} already has an active deployment in progress.`);
    }
    const dbActive = this.dbContext.repos.deployments.findAllActive().find((dep) => {
      if (dep.applicationId !== appId) return false;
      return prNumber !== null
        ? dep.environment === 'preview' && dep.prNumber === prNumber
        : !(dep.environment === 'preview' && dep.prNumber !== null);
    });
    if (dbActive) {
      const label = prNumber !== null ? `PR #${prNumber} preview of '${appId}'` : `Application '${appId}'`;
      throw new ConflictError(
        `${label} already has an active deployment (${dbActive.id}, state: ${dbActive.state}).`,
      );
    }
  }

  public async triggerDeployment(input: TriggerDeploymentInput): Promise<{
    deploymentId: string;
    releaseId: string;
    state: string;
  }> {
    if (this.shuttingDown) {
      throw new ConflictError('Deployment engine is shutting down.');
    }

    const app = this.dbContext.repos.applications.findById(input.applicationId);
    if (!app) {
      throw new NotFoundError('Application', input.applicationId);
    }

    const environment = input.environment ?? 'production';
    const isPreview = environment === 'preview' && input.prNumber !== undefined && input.prNumber > 0;
    const prNumber = isPreview ? input.prNumber! : null;

    if (isPreview && app.type === 'worker') {
      throw new ValidationError(
        'Background worker applications do not support HTTP pull request previews.',
      );
    }

    this.ensureTargetNotDeploying(app.id, prNumber);

    const repo = this.dbContext.repos.repositories.findByApplicationId(app.id);

    if (!input.localSourceDir && !repo) {
      throw new ValidationError(
        `Application '${app.id}' has no connected Git repository and no source directory was provided.`,
      );
    }

    const branch = input.branch ?? repo?.defaultBranch ?? null;
    const deployment = this.dbContext.repos.deployments.create({
      applicationId: app.id,
      environment,
      sourceType: input.sourceType ?? (input.localSourceDir ? 'cli' : 'git'),
      branch,
      commitSha: input.commitSha ?? null,
      commitMessage: input.commitMessage ?? null,
      authorName: input.authorName ?? null,
      prNumber,
      triggeredBy: input.triggeredBy ?? null,
      configSnapshot: {
        appType: app.type,
        rootDirectory: app.rootDirectory,
        installCommand: app.installCommand,
        buildCommand: app.buildCommand,
        startCommand: app.startCommand,
        outputDirectory: app.outputDirectory,
        runtimeId: app.runtimeId,
        packageManager: app.packageManager,
        healthCheck: app.healthCheck,
        restartPolicy: app.restartPolicy,
        maxRestarts: app.maxRestarts,
        remoteUrl: repo?.remoteUrl ?? null,
        isPreview,
      },
    });

    if (isPreview && prNumber !== null) {
      this.dbContext.repos.previews.upsert({
        applicationId: app.id,
        prNumber,
        branch: branch ?? `pr-${prNumber}`,
        commitSha: input.commitSha ?? null,
        title: input.previewTitle ?? null,
        authorName: input.authorName ?? null,
        htmlUrl: input.previewHtmlUrl ?? null,
        deploymentId: deployment.id,
        releaseId: deployment.releaseId,
        processKey: app.type === 'server' ? makePreviewProcessKey(app.id, prNumber) : null,
        status: 'building',
        lastError: null,
      });
      this.notifyPreviewChanged(app.id, prNumber, 'building');
    }

    const queued = this.transition(deployment.id, app.id, 'QUEUED', {
      reason: isPreview ? `Queued PR #${prNumber} preview deployment` : 'Queued for execution',
    });

    if (!isPreview) {
      this.dbContext.repos.applications.update(app.id, {
        activeDeploymentId: queued.id,
        status: 'deploying',
      });
    }

    this.enqueueJob('deploy', queued.id, app.id, prNumber, input);

    return {
      deploymentId: queued.id,
      releaseId: queued.releaseId,
      state: queued.state,
    };
  }

  public async rollbackDeployment(input: RollbackDeploymentInput): Promise<{
    deploymentId: string;
    releaseId: string;
    state: string;
  }> {
    if (this.shuttingDown) {
      throw new ConflictError('Deployment engine is shutting down.');
    }

    const target = this.dbContext.repos.deployments.findById(input.deploymentId);
    if (!target) {
      throw new NotFoundError('Deployment', input.deploymentId);
    }
    const app = this.dbContext.repos.applications.findById(target.applicationId);
    if (!app) {
      throw new NotFoundError('Application', target.applicationId);
    }
    this.ensureTargetNotDeploying(app.id, null);

    const appPaths = getAppPaths(this.homeDir, app.id);
    const releaseDir = assertPathWithinBase(
      appPaths.releases,
      path.join(appPaths.releases, target.releaseId),
    );
    if (!fs.existsSync(releaseDir) || !fs.statSync(releaseDir).isDirectory()) {
      throw new ConflictError(
        `Release '${target.releaseId}' is no longer available on disk and cannot be rolled back.`,
      );
    }
    const manifest = readReleaseManifest(releaseDir);
    if (!manifest) {
      throw new ConflictError(
        `Release '${target.releaseId}' is missing a valid platform manifest and cannot be rolled back.`,
      );
    }

    // Create a new deployment record tracking the rollback (preserves full history).
    const rollbackDep = this.dbContext.repos.deployments.create({
      applicationId: app.id,
      releaseId: `rb-${target.releaseId}-${Date.now().toString(36)}`,
      environment: target.environment,
      sourceType: 'rollback',
      commitSha: target.commitSha,
      branch: target.branch,
      commitMessage: target.commitMessage,
      authorName: target.authorName,
      triggeredBy: input.triggeredBy ?? null,
      rollbackFromDeploymentId: target.id,
      configSnapshot: {
        ...target.configSnapshot,
        targetReleaseId: target.releaseId,
      },
    });

    const queued = this.transition(rollbackDep.id, app.id, 'QUEUED', {
      reason: `Queued rollback to release '${target.releaseId}'`,
    });
    this.dbContext.repos.applications.update(app.id, {
      activeDeploymentId: queued.id,
      status: 'deploying',
    });

    this.enqueueJob('rollback', queued.id, app.id, null, input);

    return {
      deploymentId: queued.id,
      releaseId: target.releaseId,
      state: queued.state,
    };
  }

  public async retryDeployment(
    deploymentId: string,
    triggeredBy?: string | null,
  ): Promise<{ deploymentId: string; releaseId: string; state: string }> {
    const dep = this.dbContext.repos.deployments.findById(deploymentId);
    if (!dep) throw new NotFoundError('Deployment', deploymentId);
    if (dep.state !== 'FAILED' && dep.state !== 'CANCELLED') {
      throw new ConflictError(
        `Only FAILED or CANCELLED deployments can be retried (current state: ${dep.state}).`,
      );
    }
    return this.triggerDeployment({
      applicationId: dep.applicationId,
      environment: dep.environment,
      ...(dep.branch ? { branch: dep.branch } : {}),
      ...(dep.commitSha ? { commitSha: dep.commitSha } : {}),
      ...(dep.prNumber !== null ? { prNumber: dep.prNumber } : {}),
      triggeredBy: triggeredBy ?? dep.triggeredBy,
    });
  }

  public async cancelDeployment(input: CancelDeploymentInput): Promise<{
    deploymentId: string;
    state: string;
  }> {
    const dep = this.dbContext.repos.deployments.findById(input.deploymentId);
    if (!dep) throw new NotFoundError('Deployment', input.deploymentId);

    if (dep.state === 'PROMOTING') {
      throw new ConflictError('Deployment is already promoting and can no longer be cancelled.');
    }
    if (
      dep.state === 'READY' ||
      dep.state === 'FAILED' ||
      dep.state === 'CANCELLED' ||
      dep.state === 'ROLLED_BACK' ||
      dep.state === 'STOPPED'
    ) {
      throw new ConflictError(`Deployment is already in terminal state '${dep.state}'.`);
    }

    // If still sitting in queue (not yet started), cancel immediately.
    const queueIdx = this.queue.findIndex((j) => j.deploymentId === dep.id);
    if (queueIdx !== -1) {
      const [job] = this.queue.splice(queueIdx, 1);
      job!.controller.abort();
      this.activeTargetKeys.delete(job!.targetKey);
      this.activeControllers.delete(dep.id);
      this.jobPromises.delete(dep.id);
      const cancelled = this.transition(dep.id, dep.applicationId, 'CANCELLED', {
        reason: `Cancelled while queued${input.triggeredBy ? ` by ${input.triggeredBy}` : ''}`,
      });
      if (isPreviewDeployment(dep)) {
        const preview = this.dbContext.repos.previews.findByAppAndPr(dep.applicationId, dep.prNumber!);
        if (preview && preview.deploymentId === dep.id) {
          this.dbContext.repos.previews.markStatus(preview.id, 'failed', {
            lastError: 'Deployment cancelled while queued.',
          });
          this.notifyPreviewChanged(dep.applicationId, dep.prNumber!, 'failed');
        }
      } else {
        this.restoreAppStatusAfterAbort(dep.applicationId);
      }
      job!.resolveDone();
      return { deploymentId: cancelled.id, state: cancelled.state };
    }

    const controller = this.activeControllers.get(dep.id);
    if (controller) {
      controller.abort();
      const jobPromise = this.jobPromises.get(dep.id);
      if (jobPromise) {
        await jobPromise;
      }
      const after = this.dbContext.repos.deployments.findById(dep.id)!;
      return { deploymentId: after.id, state: after.state };
    }

    // Fallback when no active in-memory job owns this record.
    const updated = this.transition(dep.id, dep.applicationId, 'CANCELLED', {
      reason: `Cancelled${input.triggeredBy ? ` by ${input.triggeredBy}` : ''}`,
    });
    if (!isPreviewDeployment(dep)) {
      this.restoreAppStatusAfterAbort(dep.applicationId);
    }
    return { deploymentId: updated.id, state: updated.state };
  }

  /**
   * Stops and removes an isolated PR preview deployment without ever touching
   * the application's production `current` symlink, process, or port allocation.
   */
  public async cleanupPreview(
    applicationId: string,
    prNumber: number,
  ): Promise<{ cleaned: boolean; processStopped: boolean; releaseRemoved: boolean }> {
    const appPaths = getAppPaths(this.homeDir, applicationId);
    const preview = this.dbContext.repos.previews.findByAppAndPr(applicationId, prNumber);
    const processKey = makePreviewProcessKey(applicationId, prNumber);
    const targetKey = makeTargetKey(applicationId, prNumber);

    // Abort any queued/active deployment for this exact preview slot.
    const queuedIdx = this.queue.findIndex((j) => j.targetKey === targetKey);
    if (queuedIdx !== -1) {
      const [job] = this.queue.splice(queuedIdx, 1);
      job!.controller.abort();
      this.activeTargetKeys.delete(job!.targetKey);
      this.activeControllers.delete(job!.deploymentId);
      this.jobPromises.delete(job!.deploymentId);
      try {
        this.transition(job!.deploymentId, applicationId, 'CANCELLED', {
          reason: `Preview PR #${prNumber} closed while queued.`,
        });
      } catch {
        // Already terminal.
      }
      job!.resolveDone();
    }
    for (const activeJob of this.activeJobs.values()) {
      if (activeJob.targetKey === targetKey) {
        activeJob.controller.abort();
        await activeJob.done;
      }
    }

    if (preview) {
      this.dbContext.repos.previews.markStatus(preview.id, 'cleaning_up');
    }

    let processStopped = false;
    if (this.supervisor) {
      try {
        const st = await this.supervisor.getProcessStatus(processKey);
        if (st && st.status !== 'stopped') {
          await this.supervisor.stopProcess(processKey, this.gracefulStopTimeoutMs);
          processStopped = true;
        }
      } catch {
        // Process may already be absent or stopped.
      }
    }

    if (preview?.deploymentId) {
      this.dbContext.repos.ports.releaseByDeployment(preview.deploymentId);
    }

    const currentProdRelease = readCurrentReleaseId(appPaths);
    let releaseRemoved = false;
    const candidateReleaseIds = new Set<string>();
    if (preview?.releaseId) candidateReleaseIds.add(preview.releaseId);
    for (const dep of this.dbContext.repos.deployments.listByApplication(applicationId, {
      page: 1,
      limit: 200,
    }).items) {
      if (dep.environment === 'preview' && dep.prNumber === prNumber) {
        candidateReleaseIds.add(dep.releaseId);
      }
    }
    for (const relId of candidateReleaseIds) {
      if (relId === currentProdRelease) continue;
      const relDir = path.join(appPaths.releases, relId);
      if (fs.existsSync(relDir)) {
        this.cleanupFailedReleaseDir(appPaths.releases, relDir);
        releaseRemoved = true;
      }
    }

    // Remove isolated preview source checkout dir if present.
    const previewSourceDir = path.join(appPaths.root, 'source-previews', `pr-${prNumber}`);
    try {
      const safePreviewSource = assertPathWithinBase(appPaths.root, previewSourceDir);
      if (fs.existsSync(safePreviewSource)) {
        fs.rmSync(safePreviewSource, { recursive: true, force: true });
      }
    } catch {
      // Non-fatal cleanup.
    }

    if (preview) {
      this.dbContext.repos.previews.markStatus(preview.id, 'closed', {
        domainId: null,
        hostname: null,
        internalPort: null,
        releaseId: null,
      });
      this.notifyPreviewChanged(applicationId, prNumber, 'closed');
    }

    return {
      cleaned: preview !== null || processStopped || releaseRemoved,
      processStopped,
      releaseRemoved,
    };
  }

  public listReleases(appId: string): ReleaseInfo[] {
    const app = this.dbContext.repos.applications.findById(appId);
    if (!app) throw new NotFoundError('Application', appId);

    const appPaths = getAppPaths(this.homeDir, app.id);
    const currentReleaseId = readCurrentReleaseId(appPaths) ?? app.currentReleaseId;
    const deps = this.dbContext.repos.deployments.listByApplication(app.id, {
      page: 1,
      limit: 200,
    }).items;

    const depByRelease = new Map<string, DeploymentRecord>();
    for (const d of deps) {
      if (d.sourceType !== 'rollback') {
        depByRelease.set(d.releaseId, d);
      }
    }

    const onDiskIds = new Set<string>();
    if (fs.existsSync(appPaths.releases)) {
      for (const dirent of fs.readdirSync(appPaths.releases, { withFileTypes: true })) {
        if (dirent.isDirectory() && !dirent.name.startsWith('.')) {
          onDiskIds.add(dirent.name);
        }
      }
    }

    const allIds = new Set<string>([...depByRelease.keys(), ...onDiskIds]);
    const list: ReleaseInfo[] = [];

    for (const releaseId of allIds) {
      const dep = depByRelease.get(releaseId) ?? null;
      const existsOnDisk = onDiskIds.has(releaseId);
      const manifest = existsOnDisk
        ? readReleaseManifest(path.join(appPaths.releases, releaseId))
        : null;
      list.push({
        releaseId,
        deploymentId: dep?.id ?? null,
        isCurrent: releaseId === currentReleaseId,
        existsOnDisk,
        canRollback: Boolean(dep && existsOnDisk && manifest !== null),
        state: dep?.state ?? null,
        sourceType: dep?.sourceType ?? null,
        commitSha: dep?.commitSha ?? manifest?.commitSha ?? null,
        branch: dep?.branch ?? null,
        builtAt: manifest?.builtAt ?? null,
        createdAt: dep?.createdAt ?? manifest?.builtAt ?? null,
      });
    }

    list.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    return list;
  }

  /**
   * Reconciles abandoned deployments after a server restart.
   * Never drops or duplicates a healthy running application.
   */
  public recoverAbandonedDeployments(): RecoverySummary {
    const active = this.dbContext.repos.deployments.findAllActive();
    const markedFailed: string[] = [];
    const finalizedReady: string[] = [];

    for (const dep of active) {
      if (this.activeJobs.has(dep.id) || this.queue.some((j) => j.deploymentId === dep.id)) {
        continue;
      }

      const app = this.dbContext.repos.applications.findById(dep.applicationId);
      if (!app) continue;

      const appPaths = getAppPaths(this.homeDir, app.id);
      const currentOnDisk = readCurrentReleaseId(appPaths);
      const expectedRelease =
        dep.sourceType === 'rollback' && typeof dep.configSnapshot.targetReleaseId === 'string'
          ? dep.configSnapshot.targetReleaseId
          : dep.releaseId;

      if (isPreviewDeployment(dep)) {
        const preview = this.dbContext.repos.previews.findByAppAndPr(app.id, dep.prNumber!);
        this.transition(dep.id, app.id, 'FAILED', {
          reason: 'Preview deployment interrupted by platform restart.',
          errorMessage: 'Preview deployment was interrupted by a platform restart; production unchanged.',
        });
        if (preview && preview.deploymentId === dep.id) {
          this.dbContext.repos.previews.markStatus(preview.id, 'failed', {
            lastError: 'Interrupted by platform restart.',
          });
        }
        markedFailed.push(dep.id);
        continue;
      }

      if (dep.state === 'PROMOTING' && currentOnDisk === expectedRelease) {
        this.transition(dep.id, app.id, 'READY', {
          reason: 'Finalized after platform restart (current symlink already promoted).',
        });
        this.dbContext.repos.applications.update(app.id, {
          currentReleaseId: expectedRelease,
          activeDeploymentId: null,
          status: app.type === 'static' ? 'running' : 'running',
        });
        finalizedReady.push(dep.id);
      } else {
        this.transition(dep.id, app.id, 'FAILED', {
          reason: 'Interrupted by platform restart.',
          errorMessage: 'Deployment was interrupted by a platform restart; previous release preserved.',
        });
        this.restoreAppStatusAfterAbort(app.id);
        markedFailed.push(dep.id);
      }
    }

    const candidatePortsReleased = this.dbContext.repos.ports.releaseCandidatePorts();
    return { markedFailed, finalizedReady, candidatePortsReleased };
  }

  public async waitForIdle(deploymentId?: string): Promise<void> {
    if (deploymentId) {
      const p = this.jobPromises.get(deploymentId);
      if (p) await p;
      return;
    }
    while (this.activeJobs.size > 0 || this.queue.length > 0) {
      const pending = [...this.jobPromises.values()];
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const job of this.queue.splice(0, this.queue.length)) {
      job.controller.abort();
      this.activeTargetKeys.delete(job.targetKey);
      this.activeControllers.delete(job.deploymentId);
      this.jobPromises.delete(job.deploymentId);
      try {
        this.transition(job.deploymentId, job.applicationId, 'CANCELLED', {
          reason: 'Cancelled due to platform shutdown.',
        });
        if (job.prNumber === null) {
          this.restoreAppStatusAfterAbort(job.applicationId);
        }
      } catch {
        // Ignore if already terminal.
      }
      job.resolveDone();
    }
    for (const job of this.activeJobs.values()) {
      job.controller.abort();
    }
    await this.waitForIdle();
  }

  private restoreAppStatusAfterAbort(appId: string): void {
    const app = this.dbContext.repos.applications.findById(appId);
    if (!app) return;
    const appPaths = getAppPaths(this.homeDir, appId);
    const hasCurrent = readCurrentReleaseId(appPaths) !== null || app.currentReleaseId !== null;
    this.dbContext.repos.applications.update(appId, {
      activeDeploymentId: null,
      status: hasCurrent ? 'running' : 'idle',
    });
  }

  private enqueueJob(
    kind: 'deploy' | 'rollback',
    deploymentId: string,
    applicationId: string,
    prNumber: number | null,
    input: TriggerDeploymentInput | RollbackDeploymentInput,
  ): void {
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const targetKey = makeTargetKey(applicationId, prNumber);
    const job: QueuedJob = {
      kind,
      deploymentId,
      applicationId,
      targetKey,
      prNumber,
      input,
      controller,
      done,
      resolveDone,
    };
    this.activeTargetKeys.add(targetKey);
    this.activeControllers.set(deploymentId, controller);
    this.jobPromises.set(deploymentId, done);
    this.queue.push(job);
    this.drainQueue();
  }

  private drainQueue(): void {
    while (this.activeJobs.size < this.maxConcurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.activeJobs.set(job.deploymentId, job);
      void this.runJob(job);
    }
  }

  private async runJob(job: QueuedJob): Promise<void> {
    try {
      if (job.kind === 'deploy') {
        await this.executeDeploy(job.deploymentId, job.input as TriggerDeploymentInput, job.controller.signal);
      } else {
        await this.executeRollback(
          job.deploymentId,
          job.input as RollbackDeploymentInput,
          job.controller.signal,
        );
      }
    } catch (err) {
      this.logger.error('deployment.unhandled_failure', {
        deploymentId: job.deploymentId,
        applicationId: job.applicationId,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.activeJobs.delete(job.deploymentId);
      this.activeTargetKeys.delete(job.targetKey);
      this.activeControllers.delete(job.deploymentId);
      this.jobPromises.delete(job.deploymentId);
      job.resolveDone();
      this.drainQueue();
    }
  }

  private checkCancelled(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new CancelledDeploymentError();
    }
  }

  private async executeDeploy(
    deploymentId: string,
    input: TriggerDeploymentInput,
    signal: AbortSignal,
  ): Promise<void> {
    const dep = this.dbContext.repos.deployments.findById(deploymentId)!;
    const app = this.dbContext.repos.applications.findById(dep.applicationId)!;
    const isPreview = isPreviewDeployment(dep);
    const prNumber = isPreview ? dep.prNumber! : null;
    const appPaths = ensureAppDirectories(this.homeDir, app.id);
    const releaseDir = assertPathWithinBase(
      appPaths.releases,
      path.join(appPaths.releases, dep.releaseId),
    );
    const previewProcessKey = isPreview ? makePreviewProcessKey(app.id, prNumber!) : null;
    const candidateKey = `candidate:${dep.releaseId}`;
    let candidateStarted = false;
    let previewProcessStarted = false;
    let runtimeSecrets: string[] = [];

    const markPreviewFailed = (message: string) => {
      if (!isPreview || prNumber === null) return;
      const preview = this.dbContext.repos.previews.findByAppAndPr(app.id, prNumber);
      if (preview && preview.deploymentId === deploymentId) {
        this.dbContext.repos.previews.markStatus(preview.id, 'failed', {
          lastError: message.slice(0, 500),
        });
        this.notifyPreviewChanged(app.id, prNumber, 'failed');
      }
    };

    try {
      this.checkCancelled(signal);

      // Load scoped env maps upfront so runtime secrets are always known for redaction.
      const buildEnv = this.dbContext.repos.environments.getDecryptedEnvMap(
        app.id,
        dep.environment,
        'build',
      );
      const runtimeEnv = this.dbContext.repos.environments.getDecryptedEnvMap(
        app.id,
        dep.environment,
        'runtime',
      );
      runtimeSecrets = Object.values(runtimeEnv).filter((v) => v.length >= 6);
      const runtimeEnvKeys = Object.keys(runtimeEnv);

      // 1. FETCHING_SOURCE
      this.transition(deploymentId, app.id, 'FETCHING_SOURCE', {
        reason: input.localSourceDir ? 'Preparing local source directory' : 'Fetching Git source',
      });

      let sourceDir = appPaths.source;
      let allowedSourceBase = appPaths.root;
      let resolvedCommitSha = dep.commitSha;

      if (input.localSourceDir) {
        sourceDir = path.resolve(input.localSourceDir);
        allowedSourceBase = sourceDir;
        this.appendLog(deploymentId, app.id, 'system', 'Using provided source directory', runtimeSecrets);
      } else {
        const repo = this.dbContext.repos.repositories.findByApplicationId(app.id);
        if (!repo) {
          throw new ValidationError('No Git repository is linked to this application.');
        }

        let credential: { username?: string; token: string } | undefined;
        if (repo.credentialId) {
          const dec = this.dbContext.repos.gitCredentials.getDecryptedSecret(repo.credentialId);
          credential = {
            ...(dec.metadata.username ? { username: dec.metadata.username } : {}),
            token: dec.secret,
          };
          if (dec.secret.length >= 4) runtimeSecrets.push(dec.secret);
          this.dbContext.repos.gitCredentials.touchLastUsed(repo.credentialId);
        }

        // Fetch previews into an isolated directory so they never race with production source checkout.
        const fetchTargetDir = isPreview
          ? assertPathWithinBase(
              appPaths.root,
              path.join(appPaths.root, 'source-previews', `pr-${prNumber}`),
            )
          : appPaths.source;
        sourceDir = fetchTargetDir;

        const meta = await fetchRepositorySource({
          remoteUrl: repo.remoteUrl,
          targetDir: fetchTargetDir,
          allowedBaseDir: appPaths.root,
          ...(dep.branch ? { branch: dep.branch } : {}),
          ...(dep.commitSha ? { commitSha: dep.commitSha } : {}),
          ...(credential ? { credential } : {}),
          timeoutMs: Math.min(this.buildTimeoutMs, 5 * 60 * 1000),
          signal,
          ...(input.gitOptions?.allowInsecureHttp !== undefined
            ? { allowInsecureHttp: input.gitOptions.allowInsecureHttp }
            : {}),
          ...(input.gitOptions?.allowPrivateHosts !== undefined
            ? { allowPrivateHosts: input.gitOptions.allowPrivateHosts }
            : {}),
          ...(input.gitOptions?.tempBaseDir ? { tempBaseDir: input.gitOptions.tempBaseDir } : {}),
          onLog: (stream, line) => this.appendLog(deploymentId, app.id, stream, line, runtimeSecrets),
        });

        resolvedCommitSha = meta.commitSha;
        this.dbContext.repos.repositories.touchLastSynced(repo.id);
        this.dbContext.repos.deployments.updateCommitMetadata(deploymentId, {
          commitSha: meta.commitSha,
          branch: meta.branch ?? dep.branch,
          commitMessage: meta.commitMessage ?? dep.commitMessage,
          authorName: meta.authorName ?? dep.authorName,
        });
        this.appendLog(
          deploymentId,
          app.id,
          'system',
          `Checked out commit ${meta.commitSha.slice(0, 12)}${meta.commitMessage ? ` — ${meta.commitMessage}` : ''}`,
          runtimeSecrets,
        );
      }

      this.checkCancelled(signal);

      // 2. PREPARING_ENVIRONMENT
      this.transition(deploymentId, app.id, 'PREPARING_ENVIRONMENT', {
        reason: 'Preparing isolated build-only environment',
      });
      this.appendLog(
        deploymentId,
        app.id,
        'system',
        `Loaded ${Object.keys(buildEnv).length} build-scoped variable(s); excluded ${runtimeEnvKeys.length} runtime-scoped variable(s).`,
        runtimeSecrets,
      );

      this.checkCancelled(signal);

      // 3. BUILDING (strictly build-scoped env, runtime secrets redacted only)
      this.transition(deploymentId, app.id, 'BUILDING', {
        reason: 'Running native user-space build',
      });

      const buildRes = await this.buildEngine.build({
        appId: app.id,
        releaseId: dep.releaseId,
        sourceDir,
        allowedSourceBase,
        releaseDir,
        allowedReleaseBase: appPaths.releases,
        currentSymlinkPath: appPaths.current,
        commitSha: resolvedCommitSha,
        appType: app.type,
        rootDirectory: app.rootDirectory,
        ...(app.installCommand !== null ? { installCommand: app.installCommand } : {}),
        ...(app.buildCommand !== null ? { buildCommand: app.buildCommand } : {}),
        ...(app.startCommand !== null ? { startCommand: app.startCommand } : {}),
        ...(app.outputDirectory !== null ? { outputDirectory: app.outputDirectory } : {}),
        ...(app.runtimeId !== null ? { runtimeId: app.runtimeId } : {}),
        buildEnv,
        forbiddenRuntimeEnvKeys: runtimeEnvKeys,
        runtimeSecretValuesForRedaction: runtimeSecrets,
        timeoutMs: this.buildTimeoutMs,
        maxOutputBytes: this.maxLogBytes,
        signal,
        onLog: (stream, line) => this.appendLog(deploymentId, app.id, stream, line, runtimeSecrets),
      });

      if (buildRes.cancelled) {
        throw new CancelledDeploymentError();
      }
      if (!buildRes.success) {
        const msg = buildRes.errorMessage ?? 'Build failed';
        this.transition(deploymentId, app.id, 'FAILED', {
          reason: msg,
          errorMessage: msg,
          exitCode: buildRes.exitCode,
        });
        if (isPreview) {
          markPreviewFailed(msg);
        } else {
          this.restoreAppStatusAfterAbort(app.id);
        }
        this.cleanupFailedReleaseDir(appPaths.releases, releaseDir);
        return;
      }

      this.checkCancelled(signal);

      // 4. PREPARING_RELEASE
      this.transition(deploymentId, app.id, 'PREPARING_RELEASE', {
        reason: `Validating immutable release '${dep.releaseId}'`,
      });
      if (!dirHasFiles(releaseDir)) {
        throw new Error(`Release '${dep.releaseId}' output directory is empty.`);
      }

      const startCommand =
        parseStartCommand(app.startCommand) ?? parseStartCommand(buildRes.startCommand);

      // 5. Isolated PR preview path (never modifies production symlink/process/port!)
      if (isPreview && prNumber !== null) {
        if (app.type === 'static') {
          const prevPreview = this.dbContext.repos.previews.findByAppAndPr(app.id, prNumber);
          const previousPreviewRelease = prevPreview?.releaseId ?? null;
          this.dbContext.repos.previews.upsert({
            applicationId: app.id,
            prNumber,
            branch: dep.branch ?? `pr-${prNumber}`,
            commitSha: resolvedCommitSha,
            deploymentId,
            releaseId: dep.releaseId,
            processKey: null,
            internalPort: null,
            status: 'running',
            lastError: null,
          });
          this.transition(deploymentId, app.id, 'PROMOTING', {
            reason: `Activating static preview release '${dep.releaseId}' for PR #${prNumber}`,
          });
          this.transition(deploymentId, app.id, 'READY', {
            reason: `Preview PR #${prNumber} release '${dep.releaseId}' is READY (production unchanged).`,
          });
          this.appendLog(
            deploymentId,
            app.id,
            'system',
            `Static preview release '${dep.releaseId}' ready for PR #${prNumber}.`,
            runtimeSecrets,
          );
          this.notifyPreviewChanged(app.id, prNumber, 'running');
          // Clean up superseded release dir for the same PR if not production current.
          if (
            previousPreviewRelease &&
            previousPreviewRelease !== dep.releaseId &&
            previousPreviewRelease !== readCurrentReleaseId(appPaths)
          ) {
            this.cleanupFailedReleaseDir(
              appPaths.releases,
              path.join(appPaths.releases, previousPreviewRelease),
            );
          }
          return;
        }

        if (!this.supervisor) {
          throw new CapabilityError(
            'process_supervisor',
            'Process supervisor is not connected; cannot start preview release.',
          );
        }
        if (!startCommand) {
          throw new ValidationError(
            `Application '${app.id}' (${app.type}) has no start command configured or detected.`,
          );
        }

        // Stop any previous preview instance for the SAME PR (production slot untouched!).
        const existingPreview = this.dbContext.repos.previews.findByAppAndPr(app.id, prNumber);
        const previousPreviewRelease = existingPreview?.releaseId ?? null;
        const previousPreviewDepId = existingPreview?.deploymentId ?? null;
        try {
          const prevStatus = await this.supervisor.getProcessStatus(previewProcessKey!);
          if (prevStatus && prevStatus.status !== 'stopped') {
            await this.supervisor.stopProcess(previewProcessKey!, this.gracefulStopTimeoutMs);
          }
        } catch {
          // Previous preview process may already be stopped.
        }
        if (previousPreviewDepId && previousPreviewDepId !== deploymentId) {
          this.dbContext.repos.ports.releaseByDeployment(previousPreviewDepId);
        }

        this.transition(deploymentId, app.id, 'STARTING_CANDIDATE', {
          reason: `Starting isolated preview release '${dep.releaseId}' for PR #${prNumber}`,
        });

        const previewEnv = this.buildCandidateRuntimeEnv(app, dep.releaseId, appPaths.shared, runtimeEnv);
        previewEnv.MEOWDEPLOY_ENVIRONMENT = 'preview';
        previewEnv.MEOWDEPLOY_PR_NUMBER = String(prNumber);

        const previewStatus = await this.supervisor.startProcess({
          appId: app.id,
          processKey: previewProcessKey!,
          deploymentId,
          command: startCommand,
          cwd: releaseDir,
          allowedCwdBase: appPaths.releases,
          env: previewEnv,
          secretValues: runtimeSecrets,
          allocatePort: true,
          portPurpose: 'preview',
          restartPolicy: 'on_failure',
          maxRestarts: 3,
          logFilePath: path.join(appPaths.logs, `preview-pr-${prNumber}.log`),
          healthCheck: app.healthCheck,
        });
        previewProcessStarted = true;

        // Wait for health check on preview process.
        this.transition(deploymentId, app.id, 'HEALTH_CHECK', {
          reason: `Running health check on PR #${prNumber} preview`,
          internalPort: previewStatus.internalPort,
        });
        const previewHealth = await this.verifyCandidateHealth({
          deploymentId,
          app,
          candidateKey: previewProcessKey!,
          releaseDir,
          host: previewStatus.host,
          port: previewStatus.internalPort,
          pid: previewStatus.pid,
          startTime: previewStatus.processStartTime,
          healthType: app.healthCheck.type,
          runtimeSecrets,
          signal,
        });

        if (!previewHealth.healthy) {
          await this.stopCandidateSafely(previewProcessKey!);
          previewProcessStarted = false;
          this.dbContext.repos.ports.releaseByDeployment(deploymentId);
          this.cleanupFailedReleaseDir(appPaths.releases, releaseDir);
          this.transition(deploymentId, app.id, 'FAILED', {
            reason: `Preview PR #${prNumber} failed health check.`,
            errorMessage: previewHealth.message,
            healthCheckResult: previewHealth.details,
          });
          markPreviewFailed(previewHealth.message);
          return;
        }

        this.checkCancelled(signal);

        this.transition(deploymentId, app.id, 'PROMOTING', {
          reason: `Marking PR #${prNumber} preview release '${dep.releaseId}' active`,
          internalPort: previewStatus.internalPort,
          healthCheckResult: previewHealth.details,
        });
        this.dbContext.repos.previews.upsert({
          applicationId: app.id,
          prNumber,
          branch: dep.branch ?? `pr-${prNumber}`,
          commitSha: resolvedCommitSha,
          deploymentId,
          releaseId: dep.releaseId,
          processKey: previewProcessKey!,
          internalPort: previewStatus.internalPort,
          status: 'running',
          lastError: null,
        });
        this.transition(deploymentId, app.id, 'READY', {
          reason: `Preview PR #${prNumber} is READY on private loopback port ${previewStatus.internalPort ?? 'n/a'}.`,
          internalPort: previewStatus.internalPort,
          healthCheckResult: previewHealth.details,
        });
        this.appendLog(
          deploymentId,
          app.id,
          'system',
          `Preview PR #${prNumber} running on port ${previewStatus.internalPort ?? 'n/a'} (production unchanged).`,
          runtimeSecrets,
        );
        this.notifyPreviewChanged(app.id, prNumber, 'running');
        previewProcessStarted = false;

        if (
          previousPreviewRelease &&
          previousPreviewRelease !== dep.releaseId &&
          previousPreviewRelease !== readCurrentReleaseId(appPaths)
        ) {
          this.cleanupFailedReleaseDir(
            appPaths.releases,
            path.join(appPaths.releases, previousPreviewRelease),
          );
        }
        return;
      }

      // 6. Static vs Server/Worker production promotion
      if (app.type === 'static') {
        await this.promoteRelease(deploymentId, app, appPaths, dep.releaseId, null, null, null);
        return;
      }

      // Server/worker apps require supervisor + start command + passing health check.
      if (!this.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Process supervisor is not connected; cannot start candidate release.',
        );
      }
      if (!startCommand) {
        throw new ValidationError(
          `Application '${app.id}' (${app.type}) has no start command configured or detected.`,
        );
      }

      // STARTING_CANDIDATE
      this.transition(deploymentId, app.id, 'STARTING_CANDIDATE', {
        reason: `Starting candidate release '${dep.releaseId}' on private loopback port`,
      });

      const candidateEnv = this.buildCandidateRuntimeEnv(app, dep.releaseId, appPaths.shared, runtimeEnv);
      const healthType =
        app.type === 'worker' && app.healthCheck.type === 'http' ? 'process' : app.healthCheck.type;

      const candidateStatus = await this.supervisor.startProcess({
        appId: app.id,
        processKey: candidateKey,
        deploymentId,
        command: startCommand,
        cwd: releaseDir,
        allowedCwdBase: appPaths.releases,
        env: candidateEnv,
        secretValues: runtimeSecrets,
        allocatePort: app.type === 'server',
        portPurpose: 'candidate',
        restartPolicy: 'never', // Fail fast during candidate verification.
        logFilePath: path.join(appPaths.logs, `${dep.releaseId}.log`),
        healthCheck: {
          ...app.healthCheck,
          type: healthType,
        },
      });
      candidateStarted = true;

      this.checkCancelled(signal);

      // HEALTH_CHECK
      this.transition(deploymentId, app.id, 'HEALTH_CHECK', {
        reason: `Running ${healthType} health verification on candidate`,
        internalPort: candidateStatus.internalPort,
      });

      const healthResult = await this.verifyCandidateHealth({
        deploymentId,
        app,
        candidateKey,
        releaseDir,
        host: candidateStatus.host,
        port: candidateStatus.internalPort,
        pid: candidateStatus.pid,
        startTime: candidateStatus.processStartTime,
        healthType,
        runtimeSecrets,
        signal,
      });

      if (!healthResult.healthy) {
        this.appendLog(
          deploymentId,
          app.id,
          'stderr',
          `Candidate health check failed: ${healthResult.message}`,
          runtimeSecrets,
        );
        await this.stopCandidateSafely(candidateKey);
        candidateStarted = false;
        this.cleanupFailedReleaseDir(appPaths.releases, releaseDir);
        this.transition(deploymentId, app.id, 'FAILED', {
          reason: 'Candidate failed health check; previous release preserved.',
          errorMessage: healthResult.message,
          healthCheckResult: healthResult.details,
        });
        this.restoreAppStatusAfterAbort(app.id);
        return;
      }

      this.checkCancelled(signal);

      // PROMOTING -> READY (point of no return for cancellation)
      await this.promoteRelease(
        deploymentId,
        app,
        appPaths,
        dep.releaseId,
        candidateKey,
        candidateStatus.internalPort,
        healthResult.details,
      );
      candidateStarted = false;
    } catch (err) {
      if (candidateStarted) {
        await this.stopCandidateSafely(candidateKey);
      }
      if (previewProcessStarted && previewProcessKey) {
        await this.stopCandidateSafely(previewProcessKey);
        this.dbContext.repos.ports.releaseByDeployment(deploymentId);
      }
      if (err instanceof CancelledDeploymentError || signal.aborted) {
        this.cleanupFailedReleaseDir(appPaths.releases, releaseDir);
        const cur = this.dbContext.repos.deployments.findById(deploymentId);
        if (cur && cur.state !== 'CANCELLED' && cur.state !== 'FAILED' && cur.state !== 'READY') {
          this.transition(deploymentId, app.id, 'CANCELLED', {
            reason: isPreview
              ? `Preview PR #${prNumber} cancelled; production unchanged.`
              : 'Deployment cancelled; previous release preserved.',
          });
        }
        if (isPreview) {
          markPreviewFailed('Deployment cancelled.');
        } else {
          this.restoreAppStatusAfterAbort(app.id);
        }
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      this.appendLog(deploymentId, app.id, 'stderr', `Deployment failed: ${message}`, runtimeSecrets);
      this.cleanupFailedReleaseDir(appPaths.releases, releaseDir);
      const cur = this.dbContext.repos.deployments.findById(deploymentId);
      if (cur && cur.state !== 'FAILED' && cur.state !== 'CANCELLED' && cur.state !== 'READY') {
        this.transition(deploymentId, app.id, 'FAILED', {
          reason: message,
          errorMessage: message,
        });
      }
      if (isPreview) {
        markPreviewFailed(message);
      } else {
        this.restoreAppStatusAfterAbort(app.id);
      }
    }
  }

  private async executeRollback(
    deploymentId: string,
    input: RollbackDeploymentInput,
    signal: AbortSignal,
  ): Promise<void> {
    const dep = this.dbContext.repos.deployments.findById(deploymentId)!;
    const target = this.dbContext.repos.deployments.findById(input.deploymentId)!;
    const app = this.dbContext.repos.applications.findById(dep.applicationId)!;
    const appPaths = ensureAppDirectories(this.homeDir, app.id);
    const targetReleaseId = target.releaseId;
    const releaseDir = assertPathWithinBase(
      appPaths.releases,
      path.join(appPaths.releases, targetReleaseId),
    );
    const candidateKey = `candidate:${dep.releaseId}`;
    let candidateStarted = false;
    let runtimeSecrets: string[] = [];

    try {
      this.checkCancelled(signal);

      this.transition(deploymentId, app.id, 'ROLLING_BACK', {
        reason: `Restoring existing release '${targetReleaseId}' without rebuild`,
      });
      this.appendLog(
        deploymentId,
        app.id,
        'system',
        `Rolling back to release '${targetReleaseId}' (no rebuild).`,
      );

      const manifest = readReleaseManifest(releaseDir);
      if (!manifest) {
        throw new Error(`Target release '${targetReleaseId}' is missing valid release metadata.`);
      }

      if (app.type === 'static') {
        await this.promoteRelease(deploymentId, app, appPaths, targetReleaseId, null, null, null);
        return;
      }

      if (!this.supervisor) {
        throw new CapabilityError(
          'process_supervisor',
          'Process supervisor is not connected; cannot start rollback candidate.',
        );
      }

      const runtimeEnv = this.dbContext.repos.environments.getDecryptedEnvMap(
        app.id,
        dep.environment,
        'runtime',
      );
      runtimeSecrets = Object.values(runtimeEnv).filter((v) => v.length >= 6);

      const startCommand =
        parseStartCommand(manifest.startCommand) ?? parseStartCommand(app.startCommand);
      if (!startCommand) {
        throw new ValidationError(
          `Target release '${targetReleaseId}' has no recorded or configured start command.`,
        );
      }

      this.transition(deploymentId, app.id, 'STARTING_CANDIDATE', {
        reason: `Starting rollback candidate '${targetReleaseId}'`,
      });

      const candidateEnv = this.buildCandidateRuntimeEnv(app, targetReleaseId, appPaths.shared, runtimeEnv);
      const healthType =
        app.type === 'worker' && app.healthCheck.type === 'http' ? 'process' : app.healthCheck.type;

      const candidateStatus = await this.supervisor.startProcess({
        appId: app.id,
        processKey: candidateKey,
        deploymentId,
        command: startCommand,
        cwd: releaseDir,
        allowedCwdBase: appPaths.releases,
        env: candidateEnv,
        secretValues: runtimeSecrets,
        allocatePort: app.type === 'server',
        portPurpose: 'candidate',
        restartPolicy: 'never',
        logFilePath: path.join(appPaths.logs, `${dep.releaseId}.log`),
        healthCheck: {
          ...app.healthCheck,
          type: healthType,
        },
      });
      candidateStarted = true;

      this.checkCancelled(signal);

      this.transition(deploymentId, app.id, 'HEALTH_CHECK', {
        reason: `Verifying rollback candidate '${targetReleaseId}' health`,
        internalPort: candidateStatus.internalPort,
      });

      const healthResult = await this.verifyCandidateHealth({
        deploymentId,
        app,
        candidateKey,
        releaseDir,
        host: candidateStatus.host,
        port: candidateStatus.internalPort,
        pid: candidateStatus.pid,
        startTime: candidateStatus.processStartTime,
        healthType,
        runtimeSecrets,
        signal,
      });

      if (!healthResult.healthy) {
        await this.stopCandidateSafely(candidateKey);
        candidateStarted = false;
        this.transition(deploymentId, app.id, 'FAILED', {
          reason: 'Rollback candidate failed health check.',
          errorMessage: healthResult.message,
          healthCheckResult: healthResult.details,
        });
        this.restoreAppStatusAfterAbort(app.id);
        return;
      }

      this.checkCancelled(signal);

      await this.promoteRelease(
        deploymentId,
        app,
        appPaths,
        targetReleaseId,
        candidateKey,
        candidateStatus.internalPort,
        healthResult.details,
      );
      candidateStarted = false;
    } catch (err) {
      if (candidateStarted) {
        await this.stopCandidateSafely(candidateKey);
      }
      if (err instanceof CancelledDeploymentError || signal.aborted) {
        const cur = this.dbContext.repos.deployments.findById(deploymentId);
        if (cur && cur.state !== 'CANCELLED' && cur.state !== 'FAILED' && cur.state !== 'READY') {
          this.transition(deploymentId, app.id, 'CANCELLED', {
            reason: 'Rollback cancelled; current release preserved.',
          });
        }
        this.restoreAppStatusAfterAbort(app.id);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.appendLog(deploymentId, app.id, 'stderr', `Rollback failed: ${message}`, runtimeSecrets);
      const cur = this.dbContext.repos.deployments.findById(deploymentId);
      if (cur && cur.state !== 'FAILED' && cur.state !== 'CANCELLED' && cur.state !== 'READY') {
        this.transition(deploymentId, app.id, 'FAILED', {
          reason: message,
          errorMessage: message,
        });
      }
      this.restoreAppStatusAfterAbort(app.id);
    }
  }

  private buildCandidateRuntimeEnv(
    app: ApplicationRecord,
    releaseId: string,
    sharedDir: string,
    runtimeEnv: Record<string, string>,
  ): Record<string, string> {
    const out: Record<string, string> = { ...runtimeEnv };
    out.MEOWDEPLOY_APP_ID = app.id;
    out.MEOWDEPLOY_RELEASE_ID = releaseId;
    out.MEOWDEPLOY_SHARED_DIR = sharedDir;
    if (app.runtimeId && this.runtimeManager) {
      try {
        const resolved = this.runtimeManager.resolveRuntimeEnv(app.runtimeId);
        out.PATH = resolved.envPatch.PATH;
      } catch {
        // Let spawn surface missing runtime cleanly if pinned runtime was deleted externally.
      }
    }
    return out;
  }

  private async verifyCandidateHealth(params: {
    deploymentId: string;
    app: ApplicationRecord;
    candidateKey: string;
    releaseDir: string;
    host: string;
    port: number | null;
    pid: number | null;
    startTime: string | null;
    healthType: 'http' | 'tcp' | 'process' | 'command';
    runtimeSecrets: string[];
    signal: AbortSignal;
  }): Promise<{ healthy: boolean; message: string; details: Record<string, unknown> }> {
    const cfg = params.app.healthCheck;
    const pollMs = this.healthCheckPollOverrideMs ?? Math.min(cfg.intervalMs, 1_000);
    const deadline = Date.now() + Math.max(this.candidateHealthTimeoutMs, cfg.startupGracePeriodMs + 5_000);
    let consecutiveSuccess = 0;
    let consecutiveFailure = 0;
    let lastMessage = 'Awaiting first health check';
    let lastDetails: Record<string, unknown> = {};
    const startedAt = Date.now();

    while (Date.now() < deadline) {
      this.checkCancelled(params.signal);

      // Fail fast if candidate crashed or exited.
      const st = await this.supervisor!.getProcessStatus(params.candidateKey);
      if (!st || st.status === 'crashed' || st.status === 'stopped') {
        return {
          healthy: false,
          message: `Candidate process exited prematurely (status: ${st?.status ?? 'missing'}, exitCode: ${st?.exitCode ?? 'unknown'}).`,
          details: { status: st?.status ?? 'missing', exitCode: st?.exitCode ?? null },
        };
      }

      const check = await runHealthCheck(
        {
          ...cfg,
          type: params.healthType,
        },
        {
          host: params.host,
          port: st.internalPort ?? params.port,
          pid: st.pid ?? params.pid,
          processStartTime: st.processStartTime ?? params.startTime,
          cwd: params.releaseDir,
        },
      );

      lastMessage = check.message;
      lastDetails = {
        type: check.type,
        healthy: check.healthy,
        message: check.message,
        statusCode: check.statusCode ?? null,
        durationMs: check.durationMs,
        checkedAt: check.checkedAt,
      };

      if (check.healthy) {
        consecutiveSuccess += 1;
        consecutiveFailure = 0;
        if (consecutiveSuccess >= cfg.successThreshold) {
          this.appendLog(
            params.deploymentId,
            params.app.id,
            'system',
            `Candidate passed ${consecutiveSuccess}/${cfg.successThreshold} health check(s): ${check.message}`,
            params.runtimeSecrets,
          );
          return { healthy: true, message: check.message, details: lastDetails };
        }
      } else {
        consecutiveSuccess = 0;
        const pastGrace = Date.now() - startedAt >= cfg.startupGracePeriodMs;
        if (pastGrace) {
          consecutiveFailure += 1;
          if (consecutiveFailure >= cfg.failureThreshold) {
            return { healthy: false, message: check.message, details: lastDetails };
          }
        }
      }

      await delay(pollMs, params.signal);
    }

    return {
      healthy: false,
      message: `Candidate health check timed out: ${lastMessage}`,
      details: lastDetails,
    };
  }

  private async promoteRelease(
    deploymentId: string,
    app: ApplicationRecord,
    appPaths: ReturnType<typeof getAppPaths>,
    releaseId: string,
    candidateKey: string | null,
    internalPort: number | null,
    healthCheckResult: Record<string, unknown> | null,
  ): Promise<void> {
    this.transition(deploymentId, app.id, 'PROMOTING', {
      reason: `Atomically promoting release '${releaseId}'`,
      internalPort,
      healthCheckResult,
    });

    const { previousReleaseId } = promoteReleaseSymlink(appPaths, releaseId);
    try {
      if (candidateKey && this.supervisor) {
        await this.supervisor.promoteCandidate(app.id, candidateKey, {
          gracefulTimeoutMs: this.gracefulStopTimeoutMs,
          restartPolicy: app.restartPolicy,
          maxRestarts: app.maxRestarts,
        });
      }

      this.dbContext.repos.applications.update(app.id, {
        currentReleaseId: releaseId,
        activeDeploymentId: null,
        status: 'running',
      });
      this.transition(deploymentId, app.id, 'READY', {
        reason: `Release '${releaseId}' promoted and healthy.`,
        internalPort,
        healthCheckResult,
      });
      this.appendLog(deploymentId, app.id, 'system', `Release '${releaseId}' is now READY.`);
      if (this.onReleasePromoted) {
        try {
          await this.onReleasePromoted(app.id, releaseId);
        } catch (hookErr) {
          this.logger.warn('deployment.post_promote_hook_failed', {
            appId: app.id,
            releaseId,
            message: hookErr instanceof Error ? hookErr.message : String(hookErr),
          });
        }
      }
    } catch (err) {
      // Revert current symlink if supervisor promotion or DB commit failed.
      restoreReleaseSymlink(appPaths, previousReleaseId);
      if (candidateKey) {
        await this.stopCandidateSafely(candidateKey);
      }
      throw err;
    }

    // Safely prune old releases while protecting current, immediate previous, active previews, and active deployments.
    const protectedIds = new Set<string>([releaseId]);
    if (previousReleaseId) {
      protectedIds.add(previousReleaseId);
    }
    for (const previewRelId of this.dbContext.repos.previews.listProtectedReleaseIds(app.id)) {
      protectedIds.add(previewRelId);
    }
    for (const active of this.dbContext.repos.deployments.findAllActive()) {
      if (active.applicationId === app.id) {
        protectedIds.add(active.releaseId);
        if (typeof active.configSnapshot.targetReleaseId === 'string') {
          protectedIds.add(active.configSnapshot.targetReleaseId);
        }
      }
    }
    const removed = pruneOldReleases(appPaths, this.deploymentRetentionCount, protectedIds);
    if (removed.length > 0) {
      this.logger.info('deployment.releases_pruned', {
        appId: app.id,
        removedCount: removed.length,
        removed,
      });
    }
  }

  private async stopCandidateSafely(candidateKey: string): Promise<void> {
    if (!this.supervisor) return;
    try {
      await this.supervisor.stopProcess(candidateKey, Math.min(this.gracefulStopTimeoutMs, 2_000));
    } catch {
      // Candidate may have already exited.
    }
  }

  private cleanupFailedReleaseDir(releasesBase: string, releaseDir: string): void {
    try {
      const safeDir = assertPathWithinBase(releasesBase, releaseDir);
      if (fs.existsSync(safeDir)) {
        fs.rmSync(safeDir, { recursive: true, force: true });
      }
    } catch {
      // Non-fatal cleanup.
    }
  }
}
