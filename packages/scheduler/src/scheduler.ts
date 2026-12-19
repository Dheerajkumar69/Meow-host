import fs from 'node:fs';
import type {
  DatabaseContext,
  JobExecutionRecord,
  ScheduledJobRecord,
} from '@meowdeploy/database';
import type { Logger } from '@meowdeploy/logging';
import {
  getAppPaths,
  redactString,
  runSafeCommand,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';
import { getNextCronRun, parseCronExpression, validateTimezone } from './cron.js';

const MAX_OUTPUT_EXCERPT_CHARS = 8_000;

export interface JobFailureNotification {
  jobId: string;
  jobName: string;
  executionId: string;
  applicationId: string | null;
  status: 'failed' | 'timed_out';
  exitCode: number | null;
  attempt: number;
  errorMessage: string | null;
}

export interface JobSchedulerOptions {
  homeDir: string;
  dbContext: DatabaseContext;
  eventBus: TypedEventBus<PlatformEventMap>;
  logger: Logger;
  tickIntervalMs?: number;
  maxConcurrentJobs?: number;
  maxQueuedPerJob?: number;
  executionRetentionCount?: number;
  onJobFailed?: (payload: JobFailureNotification) => void | Promise<void>;
  now?: () => Date;
}

interface PendingJobRun {
  jobId: string;
  trigger: 'schedule' | 'manual';
  done: Promise<JobExecutionRecord>;
  resolve: (rec: JobExecutionRecord) => void;
}

export class JobScheduler {
  private readonly homeDir: string;
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap>;
  private readonly logger: Logger;
  private readonly tickIntervalMs: number;
  private readonly maxConcurrentJobs: number;
  private readonly maxQueuedPerJob: number;
  private readonly executionRetentionCount: number;
  private readonly onJobFailed:
    | ((payload: JobFailureNotification) => void | Promise<void>)
    | undefined;
  private readonly now: () => Date;

  private timer: NodeJS.Timeout | null = null;
  private readonly activeJobIds = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pendingQueue: PendingJobRun[] = [];
  private activeCount = 0;
  private stopped = false;

  constructor(options: JobSchedulerOptions) {
    this.homeDir = options.homeDir;
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.logger = options.logger.child('scheduler');
    this.tickIntervalMs = Math.max(1_000, options.tickIntervalMs ?? 10_000);
    this.maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? 2);
    this.maxQueuedPerJob = Math.max(1, options.maxQueuedPerJob ?? 3);
    this.executionRetentionCount = Math.max(10, options.executionRetentionCount ?? 50);
    this.onJobFailed = options.onJobFailed;
    this.now = options.now ?? (() => new Date());
  }

  public recoverInterrupted(): { failedCount: number; rescheduledCount: number } {
    const failedCount = this.dbContext.repos.jobs.markInterruptedExecutionsFailed();
    let rescheduledCount = 0;
    const now = this.now();
    for (const job of this.dbContext.repos.jobs.listMissingNextRun()) {
      try {
        const nextRunAt = job.runAt
          ? new Date(job.runAt).toISOString()
          : getNextCronRun(job.cronExpression, job.timezone, now).toISOString();
        this.dbContext.repos.jobs.update(job.id, { nextRunAt });
        rescheduledCount += 1;
      } catch (err) {
        this.logger.warn('scheduler.reschedule_failed', {
          jobId: job.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { failedCount, rescheduledCount };
  }

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.recoverInterrupted();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    while (this.pendingQueue.length > 0) {
      const pending = this.pendingQueue.shift()!;
      const skipped = this.dbContext.repos.jobs.recordExecution({
        jobId: pending.jobId,
        status: 'skipped',
        trigger: pending.trigger,
        errorMessage: 'Scheduler shutting down.',
      });
      pending.resolve(skipped);
    }
  }

  public computeInitialNextRun(input: {
    cronExpression?: string | null;
    runAt?: string | null;
    timezone: string;
    enabled?: boolean;
  }): string | null {
    validateTimezone(input.timezone);
    if (input.enabled === false) return null;
    if (input.runAt) {
      const parsed = new Date(input.runAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error(`Invalid one-off runAt timestamp '${input.runAt}'.`);
      }
      return parsed.toISOString();
    }
    if (!input.cronExpression) {
      throw new Error('Either cronExpression or runAt is required.');
    }
    parseCronExpression(input.cronExpression);
    return getNextCronRun(input.cronExpression, input.timezone, this.now()).toISOString();
  }

  public async tick(): Promise<number> {
    if (this.stopped) return 0;
    const now = this.now();
    const dueJobs = this.dbContext.repos.jobs.listDue(now.toISOString());
    let dispatched = 0;

    for (const job of dueJobs) {
      // Advance schedule immediately so subsequent ticks cannot double-trigger this slot.
      if (job.runAt) {
        this.dbContext.repos.jobs.update(job.id, { enabled: false, nextRunAt: null });
      } else {
        try {
          const next = getNextCronRun(job.cronExpression, job.timezone, now);
          this.dbContext.repos.jobs.update(job.id, { nextRunAt: next.toISOString() });
        } catch (err) {
          this.dbContext.repos.jobs.update(job.id, {
            enabled: false,
            nextRunAt: null,
            lastStatus: 'failed',
            lastError: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }

      void this.enqueue(job, 'schedule');
      dispatched += 1;
    }

    return dispatched;
  }

  public runNow(jobId: string): Promise<JobExecutionRecord> {
    const job = this.dbContext.repos.jobs.findById(jobId);
    if (!job) {
      throw new Error(`Scheduled job '${jobId}' not found.`);
    }
    return this.enqueue(job, 'manual');
  }

  private emitExecution(job: ScheduledJobRecord, exec: JobExecutionRecord): void {
    this.eventBus.emit('job.execution_changed', {
      jobId: job.id,
      executionId: exec.id,
      applicationId: job.applicationId,
      status: exec.status,
      exitCode: exec.exitCode,
      durationMs: exec.durationMs,
      timestamp: this.now().toISOString(),
    });
  }

  private enqueue(job: ScheduledJobRecord, trigger: 'schedule' | 'manual'): Promise<JobExecutionRecord> {
    const isBusy = this.activeJobIds.has(job.id) || this.activeCount >= this.maxConcurrentJobs;
    if (isBusy) {
      if (this.activeJobIds.has(job.id) && job.overlapPolicy === 'skip') {
        const skipped = this.dbContext.repos.jobs.recordExecution({
          jobId: job.id,
          status: 'skipped',
          trigger,
          errorMessage: 'Skipped overlapping execution (overlap policy: skip).',
        });
        this.emitExecution(job, skipped);
        return Promise.resolve(skipped);
      }

      const queuedForJob = this.pendingQueue.filter((q) => q.jobId === job.id).length;
      if (queuedForJob >= this.maxQueuedPerJob) {
        const skipped = this.dbContext.repos.jobs.recordExecution({
          jobId: job.id,
          status: 'skipped',
          trigger,
          errorMessage: `Skipped: per-job queue limit (${this.maxQueuedPerJob}) reached.`,
        });
        this.emitExecution(job, skipped);
        return Promise.resolve(skipped);
      }
    }

    let resolve!: (rec: JobExecutionRecord) => void;
    const done = new Promise<JobExecutionRecord>((res) => {
      resolve = res;
    });
    this.pendingQueue.push({ jobId: job.id, trigger, done, resolve });
    this.drain();
    return done;
  }

  private drain(): void {
    if (this.stopped) return;
    for (let i = 0; i < this.pendingQueue.length && this.activeCount < this.maxConcurrentJobs; ) {
      const candidate = this.pendingQueue[i]!;
      if (this.activeJobIds.has(candidate.jobId)) {
        i += 1;
        continue;
      }
      this.pendingQueue.splice(i, 1);
      this.activeCount += 1;
      this.activeJobIds.add(candidate.jobId);
      void this.executeWithRetries(candidate).finally(() => {
        this.activeCount -= 1;
        this.activeJobIds.delete(candidate.jobId);
        this.drain();
      });
    }
  }

  private async executeWithRetries(item: PendingJobRun): Promise<void> {
    const job = this.dbContext.repos.jobs.findById(item.jobId);
    if (!job) {
      item.resolve(
        this.dbContext.repos.jobs.recordExecution({
          jobId: item.jobId,
          status: 'skipped',
          trigger: item.trigger,
          errorMessage: 'Job was deleted before execution.',
        }),
      );
      return;
    }

    const totalAttempts = 1 + Math.min(Math.max(0, job.maxRetries), 5);
    let lastExec: JobExecutionRecord | null = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      if (this.stopped) break;

      const exec = this.dbContext.repos.jobs.recordExecution({
        jobId: job.id,
        status: 'running',
        attempt,
        trigger: item.trigger,
      });
      this.emitExecution(job, exec);

      const startedMs = Date.now();
      const controller = new AbortController();
      this.activeControllers.set(exec.id, controller);

      let cwd = this.homeDir;
      let env: Record<string, string> = {};
      let extraSecrets: string[] = [];
      let allowedCwdBase: string | undefined = undefined;

      if (job.applicationId) {
        const appPaths = getAppPaths(this.homeDir, job.applicationId);
        allowedCwdBase = appPaths.root;
        cwd = fs.existsSync(appPaths.current)
          ? appPaths.current
          : fs.existsSync(appPaths.shared)
            ? appPaths.shared
            : this.homeDir;
        if (cwd === this.homeDir) allowedCwdBase = undefined;
        try {
          env = this.dbContext.repos.environments.getDecryptedEnvMap(
            job.applicationId,
            'production',
            'runtime',
          );
          extraSecrets = Object.values(env).filter((v) => v.length >= 6);
        } catch {
          env = {};
        }
        env.MEOWDEPLOY_APP_ID = job.applicationId;
        env.MEOWDEPLOY_SHARED_DIR = appPaths.shared;
      }

      try {
        const executable = job.command[0]!;
        const args = job.command.slice(1);
        const res = await runSafeCommand({
          command: executable,
          args,
          cwd,
          ...(allowedCwdBase ? { allowedCwdBase } : {}),
          env,
          extraSecrets,
          timeoutMs: job.timeoutMs,
          maxOutputBytes: 512 * 1024,
          signal: controller.signal,
        });

        const durationMs = Date.now() - startedMs;
        const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
        const excerpt = redactString(combined, extraSecrets).slice(-MAX_OUTPUT_EXCERPT_CHARS) || null;

        if (res.timedOut) {
          lastExec = this.dbContext.repos.jobs.finishExecution(exec.id, {
            status: 'timed_out',
            exitCode: res.exitCode,
            durationMs,
            outputExcerpt: excerpt,
            errorMessage: `Job exceeded timeout of ${job.timeoutMs}ms.`,
          });
        } else if (res.exitCode === 0) {
          lastExec = this.dbContext.repos.jobs.finishExecution(exec.id, {
            status: 'succeeded',
            exitCode: 0,
            durationMs,
            outputExcerpt: excerpt,
          });
        } else {
          lastExec = this.dbContext.repos.jobs.finishExecution(exec.id, {
            status: 'failed',
            exitCode: res.exitCode,
            durationMs,
            outputExcerpt: excerpt,
            errorMessage: res.cancelled
              ? 'Job cancelled.'
              : `Command exited with code ${res.exitCode ?? 'unknown'}.`,
          });
        }
      } catch (err) {
        const durationMs = Date.now() - startedMs;
        const message = redactString(
          err instanceof Error ? err.message : String(err),
          extraSecrets,
        );
        lastExec = this.dbContext.repos.jobs.finishExecution(exec.id, {
          status: 'failed',
          durationMs,
          errorMessage: message.slice(0, 500),
        });
      } finally {
        this.activeControllers.delete(exec.id);
      }

      this.dbContext.repos.jobs.update(job.id, {
        lastRunAt: this.now().toISOString(),
        lastStatus: lastExec.status,
        lastError: lastExec.errorMessage,
      });
      this.emitExecution(job, lastExec);

      if (lastExec.status === 'succeeded') {
        break;
      }

      if (attempt < totalAttempts && !this.stopped) {
        const delayMs = Math.min(job.retryBackoffMs * 2 ** (attempt - 1), 60_000);
        await new Promise<void>((r) => setTimeout(r, delayMs));
      }
    }

    this.dbContext.repos.jobs.pruneOldExecutions(job.id, this.executionRetentionCount);

    if (
      lastExec &&
      (lastExec.status === 'failed' || lastExec.status === 'timed_out') &&
      this.onJobFailed
    ) {
      try {
        await this.onJobFailed({
          jobId: job.id,
          jobName: job.name,
          executionId: lastExec.id,
          applicationId: job.applicationId,
          status: lastExec.status,
          exitCode: lastExec.exitCode,
          attempt: lastExec.attempt,
          errorMessage: lastExec.errorMessage,
        });
      } catch (err) {
        this.logger.warn('scheduler.failure_hook_error', {
          jobId: job.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    item.resolve(lastExec!);
  }
}
