import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';

export type BackupKind = 'database' | 'volume' | 'full';
export type BackupStatus = 'creating' | 'verified' | 'failed' | 'restored';

export interface BackupRecord {
  id: string;
  kind: BackupKind;
  targetId: string | null;
  filePath: string;
  sizeBytes: number;
  sha256: string | null;
  status: BackupStatus;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

interface RawBackupRow {
  id: string;
  kind: BackupKind;
  target_id: string | null;
  file_path: string;
  size_bytes: number;
  sha256: string | null;
  status: BackupStatus;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  verified_at: string | null;
}

function toBackup(row: RawBackupRow): BackupRecord {
  return {
    id: row.id,
    kind: row.kind,
    targetId: row.target_id,
    filePath: row.file_path,
    sizeBytes: Number(row.size_bytes ?? 0),
    sha256: row.sha256,
    status: row.status,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
  };
}

export class BackupsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    kind: BackupKind;
    targetId?: string | null;
    filePath: string;
    sizeBytes?: number;
    sha256?: string | null;
    status?: BackupStatus;
    notes?: string | null;
    createdBy?: string | null;
    createdAt?: string;
    verifiedAt?: string | null;
  }): BackupRecord {
    const id = input.id ?? generateId('bkp');
    const now = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO backups (
           id, kind, target_id, file_path, size_bytes, sha256, status,
           notes, created_by, created_at, verified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.targetId ?? null,
        input.filePath,
        Math.max(0, Math.floor(input.sizeBytes ?? 0)),
        input.sha256 ?? null,
        input.status ?? 'creating',
        input.notes ?? null,
        input.createdBy ?? null,
        now,
        input.verifiedAt ?? null,
      );
    return this.findById(id)!;
  }

  public findById(id: string): BackupRecord | null {
    const row = this.db
      .prepare('SELECT * FROM backups WHERE id = ?')
      .get(id) as RawBackupRow | undefined;
    return row ? toBackup(row) : null;
  }

  public list(filter: {
    kind?: BackupKind;
    targetId?: string;
    status?: BackupStatus;
    page?: number;
    limit?: number;
  } = {}): { items: BackupRecord[]; total: number } {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.kind) {
      conditions.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.targetId) {
      conditions.push('target_id = ?');
      params.push(filter.targetId);
    }
    if (filter.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const page = Math.max(1, filter.page ?? 1);
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const offset = (page - 1) * limit;

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM backups ${whereClause}`)
      .get(...params) as { count: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM backups ${whereClause}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as RawBackupRow[];

    return {
      items: rows.map(toBackup),
      total: Number(countRow.count),
    };
  }

  public listByKind(kind: BackupKind, targetId?: string | null): BackupRecord[] {
    if (targetId !== undefined && targetId !== null) {
      const rows = this.db
        .prepare(
          `SELECT * FROM backups
           WHERE kind = ? AND target_id = ?
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(kind, targetId) as unknown as RawBackupRow[];
      return rows.map(toBackup);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM backups
         WHERE kind = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(kind) as unknown as RawBackupRow[];
    return rows.map(toBackup);
  }

  public listVerifiedByKind(kind: BackupKind, targetId?: string | null): BackupRecord[] {
    if (targetId !== undefined && targetId !== null) {
      const rows = this.db
        .prepare(
          `SELECT * FROM backups
           WHERE kind = ? AND target_id = ? AND status IN ('verified', 'restored')
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(kind, targetId) as unknown as RawBackupRow[];
      return rows.map(toBackup);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM backups
         WHERE kind = ? AND status IN ('verified', 'restored')
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(kind) as unknown as RawBackupRow[];
    return rows.map(toBackup);
  }

  public countVerifiedByKind(kind: BackupKind, targetId?: string | null): number {
    if (targetId !== undefined && targetId !== null) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM backups
           WHERE kind = ? AND target_id = ? AND status IN ('verified', 'restored')`,
        )
        .get(kind, targetId) as { count: number };
      return Number(row.count);
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM backups
         WHERE kind = ? AND status IN ('verified', 'restored')`,
      )
      .get(kind) as { count: number };
    return Number(row.count);
  }

  public markVerified(
    id: string,
    input: { sizeBytes: number; sha256: string; verifiedAt?: string; notes?: string | null },
  ): BackupRecord {
    const verifiedAt = input.verifiedAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE backups
         SET status = 'verified',
             size_bytes = ?,
             sha256 = ?,
             verified_at = ?,
             notes = COALESCE(?, notes)
         WHERE id = ?`,
      )
      .run(
        Math.max(0, Math.floor(input.sizeBytes)),
        input.sha256,
        verifiedAt,
        input.notes ?? null,
        id,
      );
    if (res.changes === 0) throw new NotFoundError('Backup', id);
    return this.findById(id)!;
  }

  public markFailed(id: string, notes: string): BackupRecord {
    const res = this.db
      .prepare(
        `UPDATE backups
         SET status = 'failed', notes = ?
         WHERE id = ?`,
      )
      .run(notes, id);
    if (res.changes === 0) throw new NotFoundError('Backup', id);
    return this.findById(id)!;
  }

  public markRestored(id: string): BackupRecord {
    const res = this.db
      .prepare(
        `UPDATE backups
         SET status = 'restored'
         WHERE id = ?`,
      )
      .run(id);
    if (res.changes === 0) throw new NotFoundError('Backup', id);
    return this.findById(id)!;
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Backup', id);
  }
}
