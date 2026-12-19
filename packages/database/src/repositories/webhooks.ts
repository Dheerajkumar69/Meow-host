import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';

export type WebhookProvider = 'github' | 'gitlab' | 'bitbucket' | 'generic';
export type WebhookEventStatus = 'received' | 'processed' | 'ignored' | 'rejected' | 'failed';

export interface WebhookEventRecord {
  id: string;
  provider: WebhookProvider;
  deliveryId: string;
  eventType: string;
  repositoryId: string | null;
  signatureValid: boolean;
  status: WebhookEventStatus;
  payloadSha256: string;
  errorMessage: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export class WebhooksRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Atomically records a webhook delivery. Returns `{ duplicate: true }` if
   * `(provider, deliveryId)` was already received (replay protection).
   */
  public recordDelivery(input: {
    provider: WebhookProvider;
    deliveryId: string;
    eventType: string;
    repositoryId?: string | null;
    signatureValid: boolean;
    status?: WebhookEventStatus;
    payloadSha256: string;
    errorMessage?: string | null;
  }): { duplicate: boolean; event: WebhookEventRecord | null } {
    const id = generateId('whk');
    const now = new Date().toISOString();

    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_events (
           id, provider, delivery_id, event_type, repository_id,
           signature_valid, status, payload_sha256, error_message, received_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.provider,
        input.deliveryId,
        input.eventType,
        input.repositoryId ?? null,
        input.signatureValid ? 1 : 0,
        input.status ?? 'received',
        input.payloadSha256,
        input.errorMessage ?? null,
        now,
      );

    if (res.changes === 0) {
      return { duplicate: true, event: null };
    }

    return {
      duplicate: false,
      event: {
        id,
        provider: input.provider,
        deliveryId: input.deliveryId,
        eventType: input.eventType,
        repositoryId: input.repositoryId ?? null,
        signatureValid: input.signatureValid,
        status: input.status ?? 'received',
        payloadSha256: input.payloadSha256,
        errorMessage: input.errorMessage ?? null,
        receivedAt: now,
        processedAt: null,
      },
    };
  }

  public updateStatus(
    id: string,
    status: WebhookEventStatus,
    errorMessage: string | null = null,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE webhook_events
         SET status = ?, error_message = ?, processed_at = ?
         WHERE id = ?`,
      )
      .run(status, errorMessage, now, id);
  }

  public listByRepository(
    repositoryId: string,
    options: { page?: number; limit?: number } = {},
  ): { items: WebhookEventRecord[]; total: number } {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(Math.max(1, options.limit ?? 25), 100);
    const offset = (page - 1) * limit;

    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS count FROM webhook_events WHERE repository_id = ?')
      .get(repositoryId) as { count: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM webhook_events
         WHERE repository_id = ?
         ORDER BY received_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(repositoryId, limit, offset) as Array<{
      id: string;
      provider: WebhookProvider;
      delivery_id: string;
      event_type: string;
      repository_id: string | null;
      signature_valid: number;
      status: WebhookEventStatus;
      payload_sha256: string;
      error_message: string | null;
      received_at: string;
      processed_at: string | null;
    }>;

    return {
      total: Number(totalRow.count),
      items: rows.map((row) => ({
        id: row.id,
        provider: row.provider,
        deliveryId: row.delivery_id,
        eventType: row.event_type,
        repositoryId: row.repository_id,
        signatureValid: row.signature_valid === 1,
        status: row.status,
        payloadSha256: row.payload_sha256,
        errorMessage: row.error_message,
        receivedAt: row.received_at,
        processedAt: row.processed_at,
      })),
    };
  }

  public countRecentRejected(repositoryId: string | null, sinceIso: string): number {
    if (repositoryId) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM webhook_events
           WHERE repository_id = ? AND status = 'rejected' AND received_at >= ?`,
        )
        .get(repositoryId, sinceIso) as { count: number };
      return Number(row.count);
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM webhook_events
         WHERE status = 'rejected' AND received_at >= ?`,
      )
      .get(sinceIso) as { count: number };
    return Number(row.count);
  }

  public pruneOldEvents(beforeIso: string): number {
    const res = this.db
      .prepare('DELETE FROM webhook_events WHERE received_at <= ?')
      .run(beforeIso);
    return Number(res.changes);
  }
}
