import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';

export type JobOverlapPolicy = 'skip' | 'queue';
export type JobExecutionStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'skipped';

export interface ScheduledJobRecord {
  id: string;
  applicationId: string | null;
  name: string;
  description: string | null;
  cronExpression: string;
  runAt: string | null;
  timezone: string;
  command: string[];
  timeoutMs: number;
  maxRetries: number;
  retryBackoffMs: number;
  enabled: boolean;
  overlapPolicy: JobOverlapPolicy;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobExecutionRecord {
  id: string;
  jobId: string;
  status: JobExecutionStatus;
  attempt: number;
  trigger: string;
  exitCode: number | null;
  durationMs: number | null;
  outputExcerpt: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

interface RawJobRow {
  id: string;
  application_id: string | null;
  name: string;
  description: string | null;
  cron_expression: string;
  run_at: string | null;
  timezone: string;
  command_json: string;
  timeout_ms: number;
  max_retries: number;
  retry_backoff_ms: number;
  enabled: number;
  overlap_policy: JobOverlapPolicy;
  last_run_at: string | null;
  next_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface RawExecutionRow {
  id: string;
  job_id: string;
  status: JobExecutionStatus;
  attempt: number;
  trigger: string;
  exit_code: number | null;
  duration_ms: number | null;
  output_excerpt: string | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

function toJob(row: RawJobRow): ScheduledJobRecord {
  let command: string[] = [];
  try {
    const parsed = JSON.parse(row.command_json) as unknown;
    if (Array.isArray(parsed)) {
      command = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    command = [];
  }
  return {
    id: row.id,
    applicationId: row.application_id,
    name: row.name,
    description: row.description,
    cronExpression: row.cron_expression,
    runAt: row.run_at,
    timezone: row.timezone,
    command,
    timeoutMs: Number(row.timeout_ms),
    maxRetries: Number(row.max_retries),
    retryBackoffMs: Number(row.retry_backoff_ms ?? 5000),
    enabled: row.enabled === 1,
    overlapPolicy: row.overlap_policy,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toExecution(row: RawExecutionRow): JobExecutionRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    status: row.status,
    attempt: Number(row.attempt ?? 1),
    trigger: row.trigger ?? 'schedule',
    exitCode: row.exit_code !== null ? Number(row.exit_code) : null,
    durationMs: row.duration_ms !== null ? Number(row.duration_ms) : null,
    outputExcerpt: row.output_excerpt,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export class JobsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    applicationId?: string | null;
    name: string;
    description?: string | null;
    cronExpression: string;
    runAt?: string | null;
    timezone?: string;
    command: string[];
    timeoutMs?: number;
    maxRetries?: number;
    retryBackoffMs?: number;
    enabled?: boolean;
    overlapPolicy?: JobOverlapPolicy;
    nextRunAt?: string | null;
  }): ScheduledJobRecord {
    const id = generateId('job');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO scheduled_jobs (
           id, application_id, name, description, cron_expression, run_at, timezone,
           command_json, timeout_ms, max_retries, retry_backoff_ms, enabled, overlap_policy,
           next_run_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.applicationId ?? null,
        input.name.trim(),
        input.description ?? null,
        input.cronExpression.trim(),
        input.runAt ?? null,
        input.timezone ?? 'UTC',
        JSON.stringify(input.command),
        input.timeoutMs ?? 300_000,
        input.maxRetries ?? 0,
        input.retryBackoffMs ?? 5_000,
        input.enabled === false ? 0 : 1,
        input.overlapPolicy ?? 'skip',
        input.nextRunAt ?? null,
        now,
        now,
      );
    return this.findById(id)!;
  }

  public findById(id: string): ScheduledJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM scheduled_jobs WHERE id = ?')
      .get(id) as RawJobRow | undefined;
    return row ? toJob(row) : null;
  }

  public list(options: { applicationId?: string } = {}): ScheduledJobRecord[] {
    const rows = options.applicationId
      ? (this.db
          .prepare('SELECT * FROM scheduled_jobs WHERE application_id = ? ORDER BY created_at DESC')
          .all(options.applicationId) as unknown as RawJobRow[])
      : (this.db
          .prepare('SELECT * FROM scheduled_jobs ORDER BY created_at DESC')
          .all() as unknown as RawJobRow[]);
    return rows.map(toJob);
  }

  public listDue(nowIso: string): ScheduledJobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_jobs
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC`,
      )
      .all(nowIso) as unknown as RawJobRow[];
    return rows.map(toJob);
  }

  public listMissingNextRun(): ScheduledJobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM scheduled_jobs WHERE enabled = 1 AND next_run_at IS NULL')
      .all() as unknown as RawJobRow[];
    return rows.map(toJob);
  }

  public update(
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      cronExpression: string;
      runAt: string | null;
      timezone: string;
      command: string[];
      timeoutMs: number;
      maxRetries: number;
      retryBackoffMs: number;
      enabled: boolean;
      overlapPolicy: JobOverlapPolicy;
      nextRunAt: string | null;
      lastRunAt: string | null;
      lastStatus: string | null;
      lastError: string | null;
    }>,
  ): ScheduledJobRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Scheduled job', id);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE scheduled_jobs
         SET name = ?, description = ?, cron_expression = ?, run_at = ?, timezone = ?,
             command_json = ?, timeout_ms = ?, max_retries = ?, retry_backoff_ms = ?,
             enabled = ?, overlap_policy = ?, next_run_at = ?, last_run_at = ?,
             last_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.description !== undefined ? patch.description : existing.description,
        patch.cronExpression !== undefined ? patch.cronExpression.trim() : existing.cronExpression,
        patch.runAt !== undefined ? patch.runAt : existing.runAt,
        patch.timezone !== undefined ? patch.timezone : existing.timezone,
        patch.command !== undefined ? JSON.stringify(patch.command) : JSON.stringify(existing.command),
        patch.timeoutMs !== undefined ? patch.timeoutMs : existing.timeoutMs,
        patch.maxRetries !== undefined ? patch.maxRetries : existing.maxRetries,
        patch.retryBackoffMs !== undefined ? patch.retryBackoffMs : existing.retryBackoffMs,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.overlapPolicy !== undefined ? patch.overlapPolicy : existing.overlapPolicy,
        patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
        patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
        patch.lastStatus !== undefined ? patch.lastStatus : existing.lastStatus,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        now,
        id,
      );
    return this.findById(id)!;
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM scheduled_jobs WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Scheduled job', id);
  }

  public recordExecution(input: {
    jobId: string;
    status: JobExecutionStatus;
    attempt?: number;
    trigger?: string;
    errorMessage?: string | null;
    finishedAt?: string | null;
  }): JobExecutionRecord {
    const id = generateId('jex');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO job_executions (
           id, job_id, status, attempt, trigger, error_message, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.jobId,
        input.status,
        input.attempt ?? 1,
        input.trigger ?? 'schedule',
        input.errorMessage ?? null,
        now,
        input.finishedAt ?? (input.status === 'skipped' ? now : null),
      );
    return this.findExecutionById(id)!;
  }

  public finishExecution(
    id: string,
    result: {
      status: Exclude<JobExecutionStatus, 'running'>;
      exitCode?: number | null;
      durationMs?: number | null;
      outputExcerpt?: string | null;
      errorMessage?: string | null;
    },
  ): JobExecutionRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE job_executions
         SET status = ?, exit_code = ?, duration_ms = ?, output_excerpt = ?,
             error_message = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        result.status,
        result.exitCode ?? null,
        result.durationMs ?? null,
        result.outputExcerpt ?? null,
        result.errorMessage ?? null,
        now,
        id,
      );
    return this.findExecutionById(id)!;
  }

  public findExecutionById(id: string): JobExecutionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM job_executions WHERE id = ?')
      .get(id) as RawExecutionRow | undefined;
    return row ? toExecution(row) : null;
  }

  public listExecutions(
    jobId: string,
    options: { page?: number; limit?: number } = {},
  ): { items: JobExecutionRecord[]; total: number } {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(Math.max(1, options.limit ?? 25), 200);
    const offset = (page - 1) * limit;
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS count FROM job_executions WHERE job_id = ?')
      .get(jobId) as { count: number };
    const rows = this.db
      .prepare(
        `SELECT * FROM job_executions
         WHERE job_id = ?
         ORDER BY started_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(jobId, limit, offset) as unknown as RawExecutionRow[];
    return { items: rows.map(toExecution), total: Number(totalRow.count) };
  }

  public markInterruptedExecutionsFailed(): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE job_executions
         SET status = 'failed', error_message = 'Interrupted by platform restart.', finished_at = ?
         WHERE status = 'running'`,
      )
      .run(now);
    return Number(res.changes);
  }

  public pruneOldExecutions(jobId: string, keepCount: number): number {
    const keep = Math.max(1, keepCount);
    const res = this.db
      .prepare(
        `DELETE FROM job_executions
         WHERE job_id = ? AND id NOT IN (
           SELECT id FROM job_executions
           WHERE job_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?
         )`,
      )
      .run(jobId, jobId, keep);
    return Number(res.changes);
  }
}
