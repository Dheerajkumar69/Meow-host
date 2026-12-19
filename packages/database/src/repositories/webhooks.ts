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
}
