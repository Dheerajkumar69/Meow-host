import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { redactString, redactValue } from '@meowdeploy/shared';

export interface AuditLogRecord {
  id: string;
  actorId: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  summary: string;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: string;
}

export class AuditLogsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public record(input: {
    actorId?: string | null;
    actorRole?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    summary: string;
    metadata?: Record<string, unknown>;
    ipAddress?: string | null;
    extraSecrets?: readonly string[];
  }): AuditLogRecord {
    const id = generateId('aud');
    const now = new Date().toISOString();
    const safeSummary = redactString(input.summary, input.extraSecrets);
    const safeMetadata = input.metadata
      ? (redactValue(
          input.metadata,
          input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {},
        ) as Record<string, unknown>)
      : null;

    this.db
      .prepare(
        `INSERT INTO audit_logs (
           id, actor_id, actor_role, action, resource_type, resource_id,
           summary, metadata_json, ip_address, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.actorId ?? null,
        input.actorRole ?? null,
        input.action,
        input.resourceType,
        input.resourceId ?? null,
        safeSummary,
        safeMetadata ? JSON.stringify(safeMetadata) : null,
        input.ipAddress ?? null,
        now,
      );

    return {
      id,
      actorId: input.actorId ?? null,
      actorRole: input.actorRole ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      summary: safeSummary,
      metadata: safeMetadata,
      ipAddress: input.ipAddress ?? null,
      createdAt: now,
    };
  }

  public list(options: {
    actorId?: string;
    resourceType?: string;
    action?: string;
    page?: number;
    limit?: number;
  } = {}): { items: AuditLogRecord[]; total: number } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (options.actorId) {
      clauses.push('actor_id = ?');
      params.push(options.actorId);
    }
    if (options.resourceType) {
      clauses.push('resource_type = ?');
      params.push(options.resourceType);
    }
    if (options.action) {
      clauses.push('action = ?');
      params.push(options.action);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const page = options.page ?? 1;
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const offset = (page - 1) * limit;

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM audit_logs ${where}`)
      .get(...params) as { count: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM audit_logs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<{
      id: string;
      actor_id: string | null;
      actor_role: string | null;
      action: string;
      resource_type: string;
      resource_id: string | null;
      summary: string;
      metadata_json: string | null;
      ip_address: string | null;
      created_at: string;
    }>;

    return {
      total: Number(totalRow.count),
      items: rows.map((row) => ({
        id: row.id,
        actorId: row.actor_id,
        actorRole: row.actor_role,
        action: row.action,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        summary: row.summary,
        metadata: row.metadata_json
          ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
          : null,
        ipAddress: row.ip_address,
        createdAt: row.created_at,
      })),
    };
  }
}
