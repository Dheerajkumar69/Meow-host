import type { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret, type KeyManager } from '@meowdeploy/security';

export class SettingsRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly keyManager: KeyManager,
  ) {}

  public set<T>(
    key: string,
    value: T,
    options: { encrypted?: boolean; updatedBy?: string | null } = {},
  ): void {
    const encrypted = options.encrypted ?? false;
    const serialized = JSON.stringify(value);
    const stored = encrypted
      ? encryptSecret(serialized, this.keyManager, `setting:${key}`)
      : serialized;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO platform_settings (key, value_json, is_encrypted, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           is_encrypted = excluded.is_encrypted,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(key, stored, encrypted ? 1 : 0, options.updatedBy ?? null, now);
  }

  public get<T = unknown>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json, is_encrypted FROM platform_settings WHERE key = ?')
      .get(key) as { value_json: string; is_encrypted: number } | undefined;
    if (!row) return null;

    const raw =
      row.is_encrypted === 1
        ? decryptSecret(row.value_json, this.keyManager, `setting:${key}`)
        : row.value_json;
    return JSON.parse(raw) as T;
  }

  public listKeys(): Array<{ key: string; isEncrypted: boolean; updatedAt: string }> {
    const rows = this.db
      .prepare('SELECT key, is_encrypted, updated_at FROM platform_settings ORDER BY key ASC')
      .all() as Array<{ key: string; is_encrypted: number; updated_at: string }>;

    return rows.map((row) => ({
      key: row.key,
      isEncrypted: row.is_encrypted === 1,
      updatedAt: row.updated_at,
    }));
  }

  public delete(key: string): void {
    this.db.prepare('DELETE FROM platform_settings WHERE key = ?').run(key);
  }
}
