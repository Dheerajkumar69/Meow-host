import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';

export interface SessionRecord {
  id: string;
  userId: string;
  label: string | null;
  kind: 'session' | 'api_token';
  ipAddress: string | null;
  userAgent: string | null;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface RawSessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  label: string | null;
  kind: 'session' | 'api_token';
  ip_address: string | null;
  user_agent: string | null;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

function toSession(row: RawSessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    label: row.label,
    kind: row.kind,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
  };
}

export class SessionsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    userId: string;
    tokenHash: string;
    label?: string | null;
    kind?: 'session' | 'api_token';
    ipAddress?: string | null;
    userAgent?: string | null;
    expiresAt: string;
  }): SessionRecord {
    const id = input.id ?? generateId('ses');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, label, kind, ip_address, user_agent, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        input.tokenHash,
        input.label ?? null,
        input.kind ?? 'session',
        input.ipAddress ?? null,
        input.userAgent ?? null,
        input.expiresAt,
        now,
      );

    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(id) as unknown as RawSessionRow;
    return toSession(row);
  }

  public findActiveByTokenHash(tokenHash: string, nowIso = new Date().toISOString()): SessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(tokenHash, nowIso) as RawSessionRow | undefined;
    return row ? toSession(row) : null;
  }

  public touch(id: string, nowIso = new Date().toISOString()): void {
    this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE id = ?').run(nowIso, id);
  }

  public findById(id: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | RawSessionRow
      | undefined;
    return row ? toSession(row) : null;
  }

  public revokeById(id: string): void {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now, id);
    if (res.changes === 0) throw new NotFoundError('Session', id);
  }

  public revokeByIdForUser(id: string, userId: string): void {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        'UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
      )
      .run(now, id, userId);
    if (res.changes === 0) throw new NotFoundError('Session', id);
  }

  public revokeAllForUser(userId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(now, userId);
    return Number(res.changes);
  }

  public revokeAllExcept(userId: string, keepSessionId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
      )
      .run(now, userId, keepSessionId);
    return Number(res.changes);
  }

  public listForUser(userId: string): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as unknown as RawSessionRow[];
    return rows.map(toSession);
  }

  public pruneExpired(nowIso = new Date().toISOString()): number {
    const res = this.db
      .prepare('DELETE FROM sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
      .run(nowIso);
    return Number(res.changes);
  }
}
