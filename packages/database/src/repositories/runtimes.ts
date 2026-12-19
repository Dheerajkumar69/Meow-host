import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { ConflictError, NotFoundError } from '@meowdeploy/shared';

export type RuntimeInstallStatus = 'installing' | 'ready' | 'broken' | 'removing';

export interface RuntimeVersionRecord {
  id: string;
  runtimeName: string;
  version: string;
  arch: string;
  glibcMin: string | null;
  installPath: string;
  sha256: string | null;
  status: RuntimeInstallStatus;
  installedAt: string;
}

interface RawRuntimeVersionRow {
  id: string;
  runtime_name: string;
  version: string;
  arch: string;
  glibc_min: string | null;
  install_path: string;
  sha256: string | null;
  status: RuntimeInstallStatus;
  installed_at: string;
}

function toRecord(row: RawRuntimeVersionRow): RuntimeVersionRecord {
  return {
    id: row.id,
    runtimeName: row.runtime_name,
    version: row.version,
    arch: row.arch,
    glibcMin: row.glibc_min,
    installPath: row.install_path,
    sha256: row.sha256,
    status: row.status,
    installedAt: row.installed_at,
  };
}

export class RuntimesRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    runtimeName: string;
    version: string;
    arch: string;
    glibcMin?: string | null;
    installPath: string;
    sha256?: string | null;
    status?: RuntimeInstallStatus;
  }): RuntimeVersionRecord {
    const id = input.id ?? generateId('rt');
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO runtime_versions
             (id, runtime_name, version, arch, glibc_min, install_path, sha256, status, installed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.runtimeName,
          input.version,
          input.arch,
          input.glibcMin ?? null,
          input.installPath,
          input.sha256 ?? null,
          input.status ?? 'installing',
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(
          `Runtime '${input.runtimeName}@${input.version}' (${input.arch}) already exists.`,
        );
      }
      throw err;
    }
    return this.findById(id)!;
  }

  public findById(id: string): RuntimeVersionRecord | null {
    const row = this.db.prepare('SELECT * FROM runtime_versions WHERE id = ?').get(id) as
      | RawRuntimeVersionRow
      | undefined;
    return row ? toRecord(row) : null;
  }

  public findBySpec(
    runtimeName: string,
    version: string,
    arch: string,
  ): RuntimeVersionRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM runtime_versions WHERE runtime_name = ? AND version = ? AND arch = ?',
      )
      .get(runtimeName, version, arch) as RawRuntimeVersionRow | undefined;
    return row ? toRecord(row) : null;
  }

  public list(filter?: { runtimeName?: string; status?: RuntimeInstallStatus }): RuntimeVersionRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.runtimeName) {
      clauses.push('runtime_name = ?');
      params.push(filter.runtimeName);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM runtime_versions ${where} ORDER BY runtime_name ASC, installed_at DESC`)
      .all(...params) as unknown as RawRuntimeVersionRow[];
    return rows.map(toRecord);
  }

  public updateStatus(
    id: string,
    status: RuntimeInstallStatus,
    patch?: { sha256?: string | null; installPath?: string; glibcMin?: string | null },
  ): RuntimeVersionRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Runtime', id);
    this.db
      .prepare(
        `UPDATE runtime_versions
         SET status = ?, sha256 = ?, install_path = ?, glibc_min = ?
         WHERE id = ?`,
      )
      .run(
        status,
        patch?.sha256 !== undefined ? patch.sha256 : existing.sha256,
        patch?.installPath ?? existing.installPath,
        patch?.glibcMin !== undefined ? patch.glibcMin : existing.glibcMin,
        id,
      );
    return this.findById(id)!;
  }

  public countReferencingApplications(runtimeId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM applications WHERE runtime_id = ?')
      .get(runtimeId) as { count: number };
    return Number(row.count);
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM runtime_versions WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Runtime', id);
  }
}
