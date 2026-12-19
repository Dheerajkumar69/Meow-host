import type { DatabaseSync } from 'node:sqlite';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  reencryptSecret,
  type KeyManager,
} from '@meowdeploy/security';
import {
  EnvVarInputSchema,
  NotFoundError,
  type EnvEnvironment,
  type EnvScope,
} from '@meowdeploy/shared';
import { withTransaction } from '../connection.js';

export interface EnvironmentRecord {
  id: string;
  applicationId: string;
  name: EnvEnvironment;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EnvVarMetadata {
  id: string;
  applicationId: string;
  environment: EnvEnvironment;
  scope: EnvScope;
  key: string;
  isSecret: boolean;
  version: number;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawEnvVarRow {
  id: string;
  application_id: string;
  environment: EnvEnvironment;
  scope: EnvScope;
  key: string;
  value_enc: string;
  is_secret: number;
  version: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export function buildEnvVarAad(
  applicationId: string,
  environment: EnvEnvironment,
  scope: EnvScope,
  key: string,
): string {
  return `env:${applicationId}:${environment}:${scope}:${key}`;
}

export class EnvironmentsRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly keyManager: KeyManager,
  ) {}

  public listEnvironments(applicationId: string): EnvironmentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM environments WHERE application_id = ? ORDER BY is_default DESC, name ASC')
      .all(applicationId) as Array<{
      id: string;
      application_id: string;
      name: EnvEnvironment;
      description: string | null;
      is_default: number;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      applicationId: row.application_id,
      name: row.name,
      description: row.description,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public setVariable(input: {
    applicationId: string;
    environment?: EnvEnvironment;
    scope?: EnvScope;
    key: string;
    value: string;
    isSecret?: boolean;
    updatedBy?: string | null;
  }): EnvVarMetadata {
    const parsed = EnvVarInputSchema.parse({
      key: input.key,
      value: input.value,
      environment: input.environment ?? 'production',
      scope: input.scope ?? 'runtime',
      isSecret: input.isSecret ?? true,
    });

    const aad = buildEnvVarAad(input.applicationId, parsed.environment, parsed.scope, parsed.key);
    const valueEnc = encryptSecret(parsed.value, this.keyManager, aad);
    const now = new Date().toISOString();

    const existing = this.db
      .prepare(
        `SELECT id, version FROM environment_variables
         WHERE application_id = ? AND environment = ? AND scope = ? AND key = ?`,
      )
      .get(input.applicationId, parsed.environment, parsed.scope, parsed.key) as
      | { id: string; version: number }
      | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE environment_variables
           SET value_enc = ?, is_secret = ?, version = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          valueEnc,
          parsed.isSecret ? 1 : 0,
          Number(existing.version) + 1,
          input.updatedBy ?? null,
          now,
          existing.id,
        );
      return this.getMetadataById(existing.id)!;
    }

    const id = generateId('var');
    this.db
      .prepare(
        `INSERT INTO environment_variables
           (id, application_id, environment, scope, key, value_enc, is_secret, version, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        id,
        input.applicationId,
        parsed.environment,
        parsed.scope,
        parsed.key,
        valueEnc,
        parsed.isSecret ? 1 : 0,
        input.updatedBy ?? null,
        now,
        now,
      );

    return this.getMetadataById(id)!;
  }

  private getMetadataById(id: string): EnvVarMetadata | null {
    const row = this.db
      .prepare(
        `SELECT id, application_id, environment, scope, key, is_secret, version, updated_by, created_at, updated_at
         FROM environment_variables WHERE id = ?`,
      )
      .get(id) as Omit<RawEnvVarRow, 'value_enc'> | undefined;

    if (!row) return null;
    return {
      id: row.id,
      applicationId: row.application_id,
      environment: row.environment,
      scope: row.scope,
      key: row.key,
      isSecret: row.is_secret === 1,
      version: Number(row.version),
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Lists variable keys and metadata without ever decrypting stored values. */
  public listVariableMetadata(
    applicationId: string,
    filter?: { environment?: EnvEnvironment; scope?: EnvScope },
  ): EnvVarMetadata[] {
    const clauses = ['application_id = ?'];
    const params: (string | number)[] = [applicationId];

    if (filter?.environment) {
      clauses.push('environment = ?');
      params.push(filter.environment);
    }
    if (filter?.scope) {
      clauses.push('scope = ?');
      params.push(filter.scope);
    }

    const rows = this.db
      .prepare(
        `SELECT id, application_id, environment, scope, key, is_secret, version, updated_by, created_at, updated_at
         FROM environment_variables
         WHERE ${clauses.join(' AND ')}
         ORDER BY environment ASC, scope ASC, key ASC`,
      )
      .all(...params) as unknown as Array<Omit<RawEnvVarRow, 'value_enc'>>;

    return rows.map((row) => ({
      id: row.id,
      applicationId: row.application_id,
      environment: row.environment,
      scope: row.scope,
      key: row.key,
      isSecret: row.is_secret === 1,
      version: Number(row.version),
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Returns decrypted variables strictly filtered to ONE environment and ONE scope
   * so production runtime secrets are never leaked into builds by default.
   */
  public getDecryptedEnvMap(
    applicationId: string,
    environment: EnvEnvironment,
    scope: EnvScope,
  ): Record<string, string> {
    const rows = this.db
      .prepare(
        `SELECT key, value_enc FROM environment_variables
         WHERE application_id = ? AND environment = ? AND scope = ?`,
      )
      .all(applicationId, environment, scope) as Array<{ key: string; value_enc: string }>;

    const result: Record<string, string> = {};
    for (const row of rows) {
      const aad = buildEnvVarAad(applicationId, environment, scope, row.key);
      result[row.key] = decryptSecret(row.value_enc, this.keyManager, aad);
    }
    return result;
  }

  public deleteVariable(
    applicationId: string,
    environment: EnvEnvironment,
    scope: EnvScope,
    key: string,
  ): void {
    const res = this.db
      .prepare(
        `DELETE FROM environment_variables
         WHERE application_id = ? AND environment = ? AND scope = ? AND key = ?`,
      )
      .run(applicationId, environment, scope, key);
    if (res.changes === 0) {
      throw new NotFoundError('Environment variable', `${environment}:${scope}:${key}`);
    }
  }

  /** Re-encrypts any rows sealed under retired keys using the active key. */
  public reencryptAllVariables(): { inspected: number; rotated: number } {
    const rows = this.db
      .prepare('SELECT id, application_id, environment, scope, key, value_enc FROM environment_variables')
      .all() as Array<{
      id: string;
      application_id: string;
      environment: EnvEnvironment;
      scope: EnvScope;
      key: string;
      value_enc: string;
    }>;

    let rotated = 0;
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const update = this.db.prepare(
        'UPDATE environment_variables SET value_enc = ?, updated_at = ? WHERE id = ?',
      );
      for (const row of rows) {
        const aad = buildEnvVarAad(row.application_id, row.environment, row.scope, row.key);
        const result = reencryptSecret(row.value_enc, this.keyManager, aad);
        if (result.rotated) {
          update.run(result.envelope, now, row.id);
          rotated += 1;
        }
      }
    });

    return { inspected: rows.length, rotated };
  }
}
