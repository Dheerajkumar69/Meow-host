import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';

export type RuntimeProcessStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'crashed';

export interface RuntimeProcessRecord {
  id: string;
  applicationId: string;
  deploymentId: string | null;
  pid: number | null;
  processStartTime: string | null;
  command: string;
  internalPort: number | null;
  status: RuntimeProcessStatus;
  restartCount: number;
  lastHealthStatus: string | null;
  lastHealthAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  updatedAt: string;
}

interface RawProcessRow {
  id: string;
  application_id: string;
  deployment_id: string | null;
  pid: number | null;
  process_start_time: string | null;
  command: string;
  internal_port: number | null;
  status: RuntimeProcessStatus;
  restart_count: number;
  last_health_status: string | null;
  last_health_at: string | null;
  started_at: string | null;
  stopped_at: string | null;
  exit_code: number | null;
  updated_at: string;
}

function toProcess(row: RawProcessRow): RuntimeProcessRecord {
  return {
    id: row.id,
    applicationId: row.application_id,
    deploymentId: row.deployment_id,
    pid: row.pid !== null ? Number(row.pid) : null,
    processStartTime: row.process_start_time,
    command: row.command,
    internalPort: row.internal_port !== null ? Number(row.internal_port) : null,
    status: row.status,
    restartCount: Number(row.restart_count),
    lastHealthStatus: row.last_health_status,
    lastHealthAt: row.last_health_at,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    exitCode: row.exit_code !== null ? Number(row.exit_code) : null,
    updatedAt: row.updated_at,
  };
}

export class ProcessesRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    applicationId: string;
    deploymentId?: string | null;
    pid?: number | null;
    processStartTime?: string | null;
    command: string;
    internalPort?: number | null;
    status?: RuntimeProcessStatus;
    restartCount?: number;
    startedAt?: string | null;
  }): RuntimeProcessRecord {
    const id = input.id ?? generateId('prc');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO runtime_processes (
           id, application_id, deployment_id, pid, process_start_time, command,
           internal_port, status, restart_count, started_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.applicationId,
        input.deploymentId ?? null,
        input.pid ?? null,
        input.processStartTime ?? null,
        input.command,
        input.internalPort ?? null,
        input.status ?? 'starting',
        input.restartCount ?? 0,
        input.startedAt ?? now,
        now,
      );

    return this.findById(id)!;
  }

  public findById(id: string): RuntimeProcessRecord | null {
    const row = this.db.prepare('SELECT * FROM runtime_processes WHERE id = ?').get(id) as
      | RawProcessRow
      | undefined;
    return row ? toProcess(row) : null;
  }

  public findLatestByApplication(applicationId: string): RuntimeProcessRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM runtime_processes WHERE application_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
      )
      .get(applicationId) as RawProcessRow | undefined;
    return row ? toProcess(row) : null;
  }

  public listByApplication(applicationId: string, limit = 25): RuntimeProcessRecord[] {
    const bounded = Math.min(Math.max(1, limit), 200);
    const rows = this.db
      .prepare(
        'SELECT * FROM runtime_processes WHERE application_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?',
      )
      .all(applicationId, bounded) as unknown as RawProcessRow[];
    return rows.map(toProcess);
  }

  public listActive(): RuntimeProcessRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM runtime_processes WHERE status IN ('starting', 'running', 'stopping') ORDER BY updated_at DESC",
      )
      .all() as unknown as RawProcessRow[];
    return rows.map(toProcess);
  }

  public updateStatus(
    id: string,
    status: RuntimeProcessStatus,
    patch: {
      pid?: number | null;
      processStartTime?: string | null;
      internalPort?: number | null;
      exitCode?: number | null;
      stoppedAt?: string | null;
      startedAt?: string | null;
    } = {},
  ): RuntimeProcessRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('RuntimeProcess', id);
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE runtime_processes
         SET status = ?,
             pid = ?,
             process_start_time = ?,
             internal_port = ?,
             exit_code = ?,
             started_at = ?,
             stopped_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        patch.pid !== undefined ? patch.pid : existing.pid,
        patch.processStartTime !== undefined ? patch.processStartTime : existing.processStartTime,
        patch.internalPort !== undefined ? patch.internalPort : existing.internalPort,
        patch.exitCode !== undefined ? patch.exitCode : existing.exitCode,
        patch.startedAt !== undefined ? patch.startedAt : existing.startedAt,
        patch.stoppedAt !== undefined ? patch.stoppedAt : existing.stoppedAt,
        now,
        id,
      );

    return this.findById(id)!;
  }

  public updateHealth(id: string, healthStatus: string, checkedAt = new Date().toISOString()): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE runtime_processes
         SET last_health_status = ?, last_health_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(healthStatus, checkedAt, now, id);
  }

  public incrementRestartCount(id: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        'UPDATE runtime_processes SET restart_count = restart_count + 1, updated_at = ? WHERE id = ?',
      )
      .run(now, id);
    if (res.changes === 0) throw new NotFoundError('RuntimeProcess', id);
    return this.findById(id)!.restartCount;
  }

  public resetRestartCount(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE runtime_processes SET restart_count = 0, updated_at = ? WHERE id = ?')
      .run(now, id);
  }

  public markStopped(id: string, exitCode: number | null = null): RuntimeProcessRecord {
    const now = new Date().toISOString();
    return this.updateStatus(id, 'stopped', { exitCode, stoppedAt: now });
  }

  public markCrashed(id: string, exitCode: number | null = null): RuntimeProcessRecord {
    const now = new Date().toISOString();
    return this.updateStatus(id, 'crashed', { exitCode, stoppedAt: now });
  }
}
