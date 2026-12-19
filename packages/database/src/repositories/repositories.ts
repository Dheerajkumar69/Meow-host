import type { DatabaseSync } from 'node:sqlite';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  type KeyManager,
} from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';
import type { GitProviderType } from './git-credentials.js';

export interface RepositoryRecord {
  id: string;
  applicationId: string;
  provider: GitProviderType;
  remoteUrl: string;
  owner: string | null;
  name: string | null;
  defaultBranch: string;
  hasWebhookSecret: boolean;
  credentialId: string | null;
  autoDeploy: boolean;
  previewEnabled: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawRepositoryRow {
  id: string;
  application_id: string;
  provider: GitProviderType;
  remote_url: string;
  owner: string | null;
  name: string | null;
  default_branch: string;
  webhook_secret_enc: string | null;
  credential_id: string | null;
  auto_deploy: number;
  preview_enabled: number;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

function buildWebhookSecretAad(id: string, provider: GitProviderType): string {
  return `repo_webhook:${id}:${provider}`;
}

function toRecord(row: RawRepositoryRow): RepositoryRecord {
  return {
    id: row.id,
    applicationId: row.application_id,
    provider: row.provider,
    remoteUrl: row.remote_url,
    owner: row.owner,
    name: row.name,
    defaultBranch: row.default_branch,
    hasWebhookSecret: row.webhook_secret_enc !== null,
    credentialId: row.credential_id,
    autoDeploy: row.auto_deploy === 1,
    previewEnabled: row.preview_enabled === 1,
    lastSyncedAt: row.last_synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RepositoriesRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly keyManager: KeyManager,
  ) {}

  public upsert(input: {
    applicationId: string;
    provider: GitProviderType;
    remoteUrl: string;
    owner?: string | null;
    name?: string | null;
    defaultBranch?: string;
    webhookSecret?: string | null;
    credentialId?: string | null;
    autoDeploy?: boolean;
    previewEnabled?: boolean;
  }): RepositoryRecord {
    const existing = this.findRawByApplicationId(input.applicationId);
    const now = new Date().toISOString();

    if (existing) {
      let webhookSecretEnc = existing.webhook_secret_enc;
      if (input.webhookSecret !== undefined) {
        webhookSecretEnc =
          input.webhookSecret === null
            ? null
            : encryptSecret(
                input.webhookSecret,
                this.keyManager,
                buildWebhookSecretAad(existing.id, input.provider),
              );
      } else if (existing.webhook_secret_enc && existing.provider !== input.provider) {
        // Re-bind AAD if provider changed.
        const plain = decryptSecret(
          existing.webhook_secret_enc,
          this.keyManager,
          buildWebhookSecretAad(existing.id, existing.provider),
        );
        webhookSecretEnc = encryptSecret(
          plain,
          this.keyManager,
          buildWebhookSecretAad(existing.id, input.provider),
        );
      }

      this.db
        .prepare(
          `UPDATE repositories
           SET provider = ?, remote_url = ?, owner = ?, name = ?, default_branch = ?,
               webhook_secret_enc = ?, credential_id = ?, auto_deploy = ?, preview_enabled = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.provider,
          input.remoteUrl,
          input.owner !== undefined ? input.owner : existing.owner,
          input.name !== undefined ? input.name : existing.name,
          input.defaultBranch ?? existing.default_branch,
          webhookSecretEnc,
          input.credentialId !== undefined ? input.credentialId : existing.credential_id,
          input.autoDeploy !== undefined ? (input.autoDeploy ? 1 : 0) : existing.auto_deploy,
          input.previewEnabled !== undefined
            ? input.previewEnabled
              ? 1
              : 0
            : existing.preview_enabled,
          now,
          existing.id,
        );

      return this.findById(existing.id)!;
    }

    const id = generateId('repo');
    const webhookSecretEnc =
      input.webhookSecret !== undefined && input.webhookSecret !== null
        ? encryptSecret(
            input.webhookSecret,
            this.keyManager,
            buildWebhookSecretAad(id, input.provider),
          )
        : null;

    this.db
      .prepare(
        `INSERT INTO repositories (
           id, application_id, provider, remote_url, owner, name, default_branch,
           webhook_secret_enc, credential_id, auto_deploy, preview_enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.applicationId,
        input.provider,
        input.remoteUrl,
        input.owner ?? null,
        input.name ?? null,
        input.defaultBranch ?? 'main',
        webhookSecretEnc,
        input.credentialId ?? null,
        input.autoDeploy ? 1 : 0,
        input.previewEnabled ? 1 : 0,
        now,
        now,
      );

    return this.findById(id)!;
  }

  private findRawByApplicationId(applicationId: string): RawRepositoryRow | null {
    const row = this.db
      .prepare('SELECT * FROM repositories WHERE application_id = ?')
      .get(applicationId) as RawRepositoryRow | undefined;
    return row ?? null;
  }

  public findByApplicationId(applicationId: string): RepositoryRecord | null {
    const row = this.findRawByApplicationId(applicationId);
    return row ? toRecord(row) : null;
  }

  public findById(id: string): RepositoryRecord | null {
    const row = this.db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as
      | RawRepositoryRow
      | undefined;
    return row ? toRecord(row) : null;
  }

  public getDecryptedWebhookSecret(id: string): string | null {
    const row = this.db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as
      | RawRepositoryRow
      | undefined;
    if (!row) throw new NotFoundError('Repository', id);
    if (!row.webhook_secret_enc) return null;
    return decryptSecret(
      row.webhook_secret_enc,
      this.keyManager,
      buildWebhookSecretAad(row.id, row.provider),
    );
  }

  public touchLastSynced(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE repositories SET last_synced_at = ?, updated_at = ? WHERE id = ?')
      .run(now, now, id);
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM repositories WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Repository', id);
  }
}
