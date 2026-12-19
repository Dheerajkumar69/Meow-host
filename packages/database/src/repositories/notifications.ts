import type { DatabaseSync } from 'node:sqlite';
import {
  decryptSecret,
  encryptSecret,
  generateId,
  type KeyManager,
} from '@meowdeploy/security';
import { ConflictError, NotFoundError } from '@meowdeploy/shared';

export type NotificationKind = 'webhook' | 'discord' | 'telegram' | 'email';

export interface NotificationProviderMetadata {
  id: string;
  name: string;
  kind: NotificationKind;
  events: string[];
  enabled: boolean;
  cooldownSeconds: number;
  lastSentAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawNotificationRow {
  id: string;
  name: string;
  kind: NotificationKind;
  config_enc: string;
  events_json: string;
  enabled: number;
  cooldown_seconds: number;
  last_sent_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

function buildAad(id: string, kind: NotificationKind): string {
  return `notif:${id}:${kind}`;
}

function toMetadata(row: Omit<RawNotificationRow, 'config_enc'>): NotificationProviderMetadata {
  let events: string[] = [];
  try {
    const parsed = JSON.parse(row.events_json) as unknown;
    if (Array.isArray(parsed)) events = parsed.filter((e): e is string => typeof e === 'string');
  } catch {
    events = [];
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    events,
    enabled: row.enabled === 1,
    cooldownSeconds: Number(row.cooldown_seconds),
    lastSentAt: row.last_sent_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class NotificationsRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly keyManager: KeyManager,
  ) {}

  public create(input: {
    name: string;
    kind: NotificationKind;
    config: Record<string, unknown>;
    events: string[];
    enabled?: boolean;
    cooldownSeconds?: number;
    createdBy?: string | null;
  }): NotificationProviderMetadata {
    const id = generateId('ntf');
    const now = new Date().toISOString();
    const configEnc = encryptSecret(
      JSON.stringify(input.config),
      this.keyManager,
      buildAad(id, input.kind),
    );
    try {
      this.db
        .prepare(
          `INSERT INTO notification_providers (
             id, name, kind, config_enc, events_json, enabled, cooldown_seconds,
             created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name.trim(),
          input.kind,
          configEnc,
          JSON.stringify(input.events),
          input.enabled === false ? 0 : 1,
          input.cooldownSeconds ?? 300,
          input.createdBy ?? null,
          now,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(`Notification provider '${input.name}' already exists.`);
      }
      throw err;
    }
    return this.findMetadataById(id)!;
  }

  public findMetadataById(id: string): NotificationProviderMetadata | null {
    const row = this.db
      .prepare(
        `SELECT id, name, kind, events_json, enabled, cooldown_seconds,
                last_sent_at, last_status, last_error, created_by, created_at, updated_at
         FROM notification_providers WHERE id = ?`,
      )
      .get(id) as Omit<RawNotificationRow, 'config_enc'> | undefined;
    return row ? toMetadata(row) : null;
  }

  public listMetadata(): NotificationProviderMetadata[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, kind, events_json, enabled, cooldown_seconds,
                last_sent_at, last_status, last_error, created_by, created_at, updated_at
         FROM notification_providers ORDER BY created_at DESC`,
      )
      .all() as unknown as Array<Omit<RawNotificationRow, 'config_enc'>>;
    return rows.map(toMetadata);
  }

  public listEnabledForEvent(eventType: string): NotificationProviderMetadata[] {
    return this.listMetadata().filter(
      (p) => p.enabled && (p.events.includes('*') || p.events.includes(eventType)),
    );
  }

  public getDecryptedConfig(id: string): {
    metadata: NotificationProviderMetadata;
    config: Record<string, unknown>;
  } {
    const row = this.db
      .prepare('SELECT * FROM notification_providers WHERE id = ?')
      .get(id) as RawNotificationRow | undefined;
    if (!row) throw new NotFoundError('Notification provider', id);
    const raw = decryptSecret(row.config_enc, this.keyManager, buildAad(row.id, row.kind));
    return {
      metadata: toMetadata(row),
      config: JSON.parse(raw) as Record<string, unknown>,
    };
  }

  public update(
    id: string,
    patch: Partial<{
      name: string;
      events: string[];
      enabled: boolean;
      cooldownSeconds: number;
      config: Record<string, unknown>;
    }>,
  ): NotificationProviderMetadata {
    const row = this.db
      .prepare('SELECT * FROM notification_providers WHERE id = ?')
      .get(id) as RawNotificationRow | undefined;
    if (!row) throw new NotFoundError('Notification provider', id);
    const now = new Date().toISOString();
    const configEnc =
      patch.config !== undefined
        ? encryptSecret(JSON.stringify(patch.config), this.keyManager, buildAad(row.id, row.kind))
        : row.config_enc;
    this.db
      .prepare(
        `UPDATE notification_providers
         SET name = ?, config_enc = ?, events_json = ?, enabled = ?, cooldown_seconds = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : row.name,
        configEnc,
        patch.events !== undefined ? JSON.stringify(patch.events) : row.events_json,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
        patch.cooldownSeconds !== undefined ? patch.cooldownSeconds : row.cooldown_seconds,
        now,
        id,
      );
    return this.findMetadataById(id)!;
  }

  public recordDeliveryResult(id: string, ok: boolean, error: string | null = null): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE notification_providers
         SET last_sent_at = ?, last_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, ok ? 'sent' : 'failed', error ? error.slice(0, 300) : null, now, id);
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM notification_providers WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Notification provider', id);
  }
}
