import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import {
  ACTIVE_DEPLOYMENT_STATES,
  assertDeploymentTransition,
  NotFoundError,
  type DeploymentState,
  type EnvEnvironment,
} from '@meowdeploy/shared';
import { withTransaction } from '../connection.js';

export type DeploymentSourceType = 'git' | 'archive' | 'cli' | 'rollback';

export interface DeploymentRecord {
  id: string;
  applicationId: string;
  releaseId: string;
  environment: EnvEnvironment;
  state: DeploymentState;
  sourceType: DeploymentSourceType;
  commitSha: string | null;
  branch: string | null;
  commitMessage: string | null;
  authorName: string | null;
  prNumber: number | null;
  triggeredBy: string | null;
  configSnapshot: Record<string, unknown>;
  internalPort: number | null;
  healthCheckResult: Record<string, unknown> | null;
  errorMessage: string | null;
  exitCode: number | null;
  rollbackFromDeploymentId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentEventRecord {
  id: string;
  deploymentId: string;
  applicationId: string;
  fromState: DeploymentState | null;
  toState: DeploymentState;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

interface RawDeploymentRow {
  id: string;
  application_id: string;
  release_id: string;
  environment: EnvEnvironment;
  state: DeploymentState;
  source_type: DeploymentSourceType;
  commit_sha: string | null;
  branch: string | null;
  commit_message: string | null;
  author_name: string | null;
  pr_number: number | null;
  triggered_by: string | null;
  config_snapshot_json: string;
  internal_port: number | null;
  health_check_result_json: string | null;
  error_message: string | null;
  exit_code: number | null;
  rollback_from_deployment_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

function toDeployment(row: RawDeploymentRow): DeploymentRecord {
  return {
    id: row.id,
    applicationId: row.application_id,
    releaseId: row.release_id,
    environment: row.environment,
    state: row.state,
    sourceType: row.source_type,
    commitSha: row.commit_sha,
    branch: row.branch,
    commitMessage: row.commit_message,
    authorName: row.author_name,
    prNumber: row.pr_number,
    triggeredBy: row.triggered_by,
    configSnapshot: JSON.parse(row.config_snapshot_json) as Record<string, unknown>,
    internalPort: row.internal_port,
    healthCheckResult: row.health_check_result_json
      ? (JSON.parse(row.health_check_result_json) as Record<string, unknown>)
      : null,
    errorMessage: row.error_message,
    exitCode: row.exit_code,
    rollbackFromDeploymentId: row.rollback_from_deployment_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DeploymentsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    applicationId: string;
    releaseId?: string;
    environment?: EnvEnvironment;
    sourceType: DeploymentSourceType;
    commitSha?: string | null;
    branch?: string | null;
    commitMessage?: string | null;
    authorName?: string | null;
    prNumber?: number | null;
    triggeredBy?: string | null;
    configSnapshot?: Record<string, unknown>;
    rollbackFromDeploymentId?: string | null;
  }): DeploymentRecord {
    const id = input.id ?? generateId('dep');
    const releaseId = input.releaseId ?? generateId('rel');
    const now = new Date().toISOString();

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO deployments (
             id, application_id, release_id, environment, state, source_type,
             commit_sha, branch, commit_message, author_name, pr_number,
             triggered_by, config_snapshot_json, rollback_from_deployment_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'REQUESTED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.applicationId,
          releaseId,
          input.environment ?? 'production',
          input.sourceType,
          input.commitSha ?? null,
          input.branch ?? null,
          input.commitMessage ?? null,
          input.authorName ?? null,
          input.prNumber ?? null,
          input.triggeredBy ?? null,
          JSON.stringify(input.configSnapshot ?? {}),
          input.rollbackFromDeploymentId ?? null,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO deployment_events (id, deployment_id, application_id, from_state, to_state, reason, created_at)
           VALUES (?, ?, ?, NULL, 'REQUESTED', 'Deployment requested', ?)`,
        )
        .run(generateId('evt'), id, input.applicationId, now);

      return this.findById(id)!;
    });
  }

  public findById(id: string): DeploymentRecord | null {
    const row = this.db.prepare('SELECT * FROM deployments WHERE id = ?').get(id) as
      | RawDeploymentRow
      | undefined;
    return row ? toDeployment(row) : null;
  }

  public findByReleaseId(releaseId: string): DeploymentRecord | null {
    const row = this.db.prepare('SELECT * FROM deployments WHERE release_id = ?').get(releaseId) as
      | RawDeploymentRow
      | undefined;
    return row ? toDeployment(row) : null;
  }

  public listAll(
    options: {
      applicationId?: string;
      state?: DeploymentState;
      page?: number;
      limit?: number;
    } = {},
  ): { items: DeploymentRecord[]; total: number } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (options.applicationId) {
      clauses.push('application_id = ?');
      params.push(options.applicationId);
    }
    if (options.state) {
      clauses.push('state = ?');
      params.push(options.state);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = options.page ?? 1;
    const limit = Math.min(Math.max(1, options.limit ?? 25), 200);
    const offset = (page - 1) * limit;

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM deployments ${where}`)
      .get(...params) as { count: number };
    const rows = this.db
      .prepare(`SELECT * FROM deployments ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as RawDeploymentRow[];

    return { items: rows.map(toDeployment), total: Number(totalRow.count) };
  }

  public listByApplication(
    applicationId: string,
    options: { page?: number; limit?: number } = {},
  ): { items: DeploymentRecord[]; total: number } {
    const page = options.page ?? 1;
    const limit = options.limit ?? 25;
    const offset = (page - 1) * limit;

    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS count FROM deployments WHERE application_id = ?')
      .get(applicationId) as { count: number };
    const rows = this.db
      .prepare(
        'SELECT * FROM deployments WHERE application_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
      )
      .all(applicationId, limit, offset) as unknown as RawDeploymentRow[];

    return { items: rows.map(toDeployment), total: Number(totalRow.count) };
  }

  public transitionState(
    deploymentId: string,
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
    return withTransaction(this.db, () => {
      const current = this.findById(deploymentId);
      if (!current) throw new NotFoundError('Deployment', deploymentId);

      assertDeploymentTransition(current.state, toState);

      const now = new Date().toISOString();
      const setStarted =
        !current.startedAt &&
        (toState === 'FETCHING_SOURCE' || toState === 'ROLLING_BACK' || toState === 'BUILDING');
      const setFinished =
        toState === 'READY' ||
        toState === 'FAILED' ||
        toState === 'CANCELLED' ||
        toState === 'ROLLED_BACK';

      this.db
        .prepare(
          `UPDATE deployments
           SET state = ?,
               internal_port = ?,
               health_check_result_json = ?,
               error_message = ?,
               exit_code = ?,
               started_at = CASE WHEN ? THEN ? ELSE started_at END,
               finished_at = CASE WHEN ? THEN ? ELSE finished_at END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          toState,
          options.internalPort !== undefined ? options.internalPort : current.internalPort,
          options.healthCheckResult !== undefined
            ? options.healthCheckResult
              ? JSON.stringify(options.healthCheckResult)
              : null
            : current.healthCheckResult
              ? JSON.stringify(current.healthCheckResult)
              : null,
          options.errorMessage !== undefined ? options.errorMessage : current.errorMessage,
          options.exitCode !== undefined ? options.exitCode : current.exitCode,
          setStarted ? 1 : 0,
          now,
          setFinished ? 1 : 0,
          now,
          now,
          deploymentId,
        );

      this.db
        .prepare(
          `INSERT INTO deployment_events (id, deployment_id, application_id, from_state, to_state, reason, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          generateId('evt'),
          deploymentId,
          current.applicationId,
          current.state,
          toState,
          options.reason ?? null,
          options.metadata ? JSON.stringify(options.metadata) : null,
          now,
        );

      return this.findById(deploymentId)!;
    });
  }

  public findActiveForApplication(applicationId: string): DeploymentRecord | null {
    const activeStates = [...ACTIVE_DEPLOYMENT_STATES];
    const placeholders = activeStates.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT * FROM deployments
         WHERE application_id = ? AND state IN (${placeholders})
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(applicationId, ...activeStates) as RawDeploymentRow | undefined;
    return row ? toDeployment(row) : null;
  }

  public findAllActive(): DeploymentRecord[] {
    const activeStates = [...ACTIVE_DEPLOYMENT_STATES];
    const placeholders = activeStates.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM deployments WHERE state IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...activeStates) as unknown as RawDeploymentRow[];
    return rows.map(toDeployment);
  }

  public getEvents(deploymentId: string): DeploymentEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM deployment_events WHERE deployment_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(deploymentId) as Array<{
      id: string;
      deployment_id: string;
      application_id: string;
      from_state: DeploymentState | null;
      to_state: DeploymentState;
      reason: string | null;
      metadata_json: string | null;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      deploymentId: row.deployment_id,
      applicationId: row.application_id,
      fromState: row.from_state,
      toState: row.to_state,
      reason: row.reason,
      metadata: row.metadata_json
        ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
        : null,
      createdAt: row.created_at,
    }));
  }

  public updateCommitMetadata(
    deploymentId: string,
    meta: {
      commitSha?: string | null;
      branch?: string | null;
      commitMessage?: string | null;
      authorName?: string | null;
    },
  ): DeploymentRecord {
    const existing = this.findById(deploymentId);
    if (!existing) throw new NotFoundError('Deployment', deploymentId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE deployments
         SET commit_sha = ?, branch = ?, commit_message = ?, author_name = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        meta.commitSha !== undefined ? meta.commitSha : existing.commitSha,
        meta.branch !== undefined ? meta.branch : existing.branch,
        meta.commitMessage !== undefined ? meta.commitMessage : existing.commitMessage,
        meta.authorName !== undefined ? meta.authorName : existing.authorName,
        now,
        deploymentId,
      );
    return this.findById(deploymentId)!;
  }

  public findRecentByCommit(
    applicationId: string,
    environment: EnvEnvironment,
    branch: string,
    commitSha: string,
    sinceIso: string,
  ): DeploymentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM deployments
         WHERE application_id = ? AND environment = ? AND branch = ? AND commit_sha = ?
           AND created_at >= ?
           AND state NOT IN ('FAILED', 'CANCELLED')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(applicationId, environment, branch, commitSha, sinceIso) as
      | RawDeploymentRow
      | undefined;
    return row ? toDeployment(row) : null;
  }
}
