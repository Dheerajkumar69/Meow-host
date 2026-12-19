import type { DatabaseSync } from 'node:sqlite';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  type KeyManager,
} from '@meowdeploy/security';
import { ConflictError, NotFoundError } from '@meowdeploy/shared';

export type ServiceEngine = 'sqlite' | 'postgres' | 'redis' | 'external';
export type ServiceMode = 'native_user_space' | 'external' | 'admin_provisioned';
export type ServiceStatus = 'stopped' | 'starting' | 'running' | 'failed' | 'unsupported';

export interface ManagedServiceRecord {
  id: string;
  applicationId: string | null;
  name: string;
  engine: ServiceEngine;
  mode: ServiceMode;
  status: ServiceStatus;
  dataDir: string | null;
  internalPort: number | null;
  hasConnectionUrl: boolean;
  config: Record<string, unknown>;
  version: string | null;
  lastHealthStatus: string | null;
  lastHealthAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawServiceRow {
  id: string;
  application_id: string | null;
  name: string;
  engine: ServiceEngine;
  mode: ServiceMode;
  status: ServiceStatus;
  data_dir: string | null;
  internal_port: number | null;
  connection_url_enc: string | null;
  config_json: string;
  version: string | null;
  last_health_status: string | null;
  last_health_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function buildAad(id: string, engine: ServiceEngine): string {
  return `svc:${id}:${engine}`;
}

function toService(row: RawServiceRow): ManagedServiceRecord {
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(row.config_json) as Record<string, unknown>;
  } catch {
    config = {};
  }
  return {
    id: row.id,
    applicationId: row.application_id,
    name: row.name,
    engine: row.engine,
    mode: row.mode,
    status: row.status,
    dataDir: row.data_dir,
    internalPort: row.internal_port !== null ? Number(row.internal_port) : null,
    hasConnectionUrl: row.connection_url_enc !== null,
    config,
    version: row.version,
    lastHealthStatus: row.last_health_status,
    lastHealthAt: row.last_health_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ServicesRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly keyManager: KeyManager,
  ) {}

  public create(input: {
    id?: string;
    applicationId?: string | null;
    name: string;
    engine: ServiceEngine;
    mode: ServiceMode;
    status?: ServiceStatus;
    dataDir?: string | null;
    internalPort?: number | null;
    connectionUrl?: string | null;
    config?: Record<string, unknown>;
    version?: string | null;
  }): ManagedServiceRecord {
    const id = input.id ?? generateId('svc');
    const now = new Date().toISOString();
    const urlEnc =
      input.connectionUrl !== undefined && input.connectionUrl !== null
        ? encryptSecret(input.connectionUrl, this.keyManager, buildAad(id, input.engine))
        : null;
    try {
      this.db
        .prepare(
          `INSERT INTO managed_services (
             id, application_id, name, engine, mode, status, data_dir, internal_port,
             connection_url_enc, config_json, version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.applicationId ?? null,
          input.name.trim(),
          input.engine,
          input.mode,
          input.status ?? 'stopped',
          input.dataDir ?? null,
          input.internalPort ?? null,
          urlEnc,
          JSON.stringify(input.config ?? {}),
          input.version ?? null,
          now,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(`Service '${input.name}' already exists.`);
      }
      throw err;
    }
    return this.findById(id)!;
  }

  public findById(id: string): ManagedServiceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM managed_services WHERE id = ?')
      .get(id) as RawServiceRow | undefined;
    return row ? toService(row) : null;
  }

  public list(options: { applicationId?: string } = {}): ManagedServiceRecord[] {
    const rows = options.applicationId
      ? (this.db
          .prepare('SELECT * FROM managed_services WHERE application_id = ? ORDER BY created_at DESC')
          .all(options.applicationId) as unknown as RawServiceRow[])
      : (this.db
          .prepare('SELECT * FROM managed_services ORDER BY created_at DESC')
          .all() as unknown as RawServiceRow[]);
    return rows.map(toService);
  }

  public getDecryptedConnectionUrl(id: string): string | null {
    const row = this.db
      .prepare('SELECT * FROM managed_services WHERE id = ?')
      .get(id) as RawServiceRow | undefined;
    if (!row) throw new NotFoundError('Managed service', id);
    if (!row.connection_url_enc) return null;
    return decryptSecret(row.connection_url_enc, this.keyManager, buildAad(row.id, row.engine));
  }

  public updateState(
    id: string,
    patch: Partial<{
      status: ServiceStatus;
      dataDir: string | null;
      internalPort: number | null;
      version: string | null;
      lastHealthStatus: string | null;
      lastHealthAt: string | null;
      lastError: string | null;
      config: Record<string, unknown>;
    }>,
  ): ManagedServiceRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Managed service', id);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE managed_services
         SET status = ?, data_dir = ?, internal_port = ?, version = ?,
             last_health_status = ?, last_health_at = ?, last_error = ?, config_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.dataDir !== undefined ? patch.dataDir : existing.dataDir,
        patch.internalPort !== undefined ? patch.internalPort : existing.internalPort,
        patch.version !== undefined ? patch.version : existing.version,
        patch.lastHealthStatus !== undefined ? patch.lastHealthStatus : existing.lastHealthStatus,
        patch.lastHealthAt !== undefined ? patch.lastHealthAt : existing.lastHealthAt,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.config !== undefined ? JSON.stringify(patch.config) : JSON.stringify(existing.config),
        now,
        id,
      );
    return this.findById(id)!;
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM managed_services WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Managed service', id);
  }
}
