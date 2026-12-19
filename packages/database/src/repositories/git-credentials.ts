import type { DatabaseSync } from 'node:sqlite';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  type KeyManager,
} from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';

export type GitProviderType = 'github' | 'gitlab' | 'bitbucket' | 'generic';

export interface GitCredentialMetadata {
  id: string;
  provider: GitProviderType;
  label: string;
  username: string | null;
  scopes: string[];
  createdBy: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawGitCredentialRow {
  id: string;
  provider: GitProviderType;
  label: string;
  username: string | null;
  secret_enc: string;
  scopes_json: string;
  created_by: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

function buildGitCredentialAad(id: string, provider: GitProviderType): string {
  return `git_cred:${id}:${provider}`;
}

function toMetadata(row: Omit<RawGitCredentialRow, 'secret_enc'>): GitCredentialMetadata {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    username: row.username,
    scopes: JSON.parse(row.scopes_json) as string[],
    createdBy: row.created_by,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class GitCredentialsRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly keyManager: KeyManager,
  ) {}

  public create(input: {
    provider: GitProviderType;
    label: string;
    username?: string | null;
    secret: string;
    scopes?: string[];
    createdBy?: string | null;
  }): GitCredentialMetadata {
    const id = generateId('gcred');
    const now = new Date().toISOString();
    const secretEnc = encryptSecret(
      input.secret,
      this.keyManager,
      buildGitCredentialAad(id, input.provider),
    );

    this.db
      .prepare(
        `INSERT INTO git_credentials
           (id, provider, label, username, secret_enc, scopes_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.provider,
        input.label.trim(),
        input.username ?? null,
        secretEnc,
        JSON.stringify(input.scopes ?? []),
        input.createdBy ?? null,
        now,
        now,
      );

    return this.findMetadataById(id)!;
  }

  public findMetadataById(id: string): GitCredentialMetadata | null {
    const row = this.db
      .prepare(
        `SELECT id, provider, label, username, scopes_json, created_by, last_used_at, created_at, updated_at
         FROM git_credentials WHERE id = ?`,
      )
      .get(id) as Omit<RawGitCredentialRow, 'secret_enc'> | undefined;
    return row ? toMetadata(row) : null;
  }

  /** Lists git credential metadata without ever decrypting stored secrets. */
  public listMetadata(provider?: GitProviderType): GitCredentialMetadata[] {
    if (provider) {
      const rows = this.db
        .prepare(
          `SELECT id, provider, label, username, scopes_json, created_by, last_used_at, created_at, updated_at
           FROM git_credentials WHERE provider = ? ORDER BY created_at DESC`,
        )
        .all(provider) as unknown as Array<Omit<RawGitCredentialRow, 'secret_enc'>>;
      return rows.map(toMetadata);
    }

    const rows = this.db
      .prepare(
        `SELECT id, provider, label, username, scopes_json, created_by, last_used_at, created_at, updated_at
         FROM git_credentials ORDER BY created_at DESC`,
      )
      .all() as unknown as Array<Omit<RawGitCredentialRow, 'secret_enc'>>;
    return rows.map(toMetadata);
  }

  public getDecryptedSecret(id: string): {
    metadata: GitCredentialMetadata;
    secret: string;
  } {
    const row = this.db
      .prepare('SELECT * FROM git_credentials WHERE id = ?')
      .get(id) as RawGitCredentialRow | undefined;
    if (!row) {
      throw new NotFoundError('Git credential', id);
    }
    const secret = decryptSecret(
      row.secret_enc,
      this.keyManager,
      buildGitCredentialAad(row.id, row.provider),
    );
    return { metadata: toMetadata(row), secret };
  }

  public touchLastUsed(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE git_credentials SET last_used_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, id);
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM git_credentials WHERE id = ?').run(id);
    if (res.changes === 0) {
      throw new NotFoundError('Git credential', id);
    }
  }
}
