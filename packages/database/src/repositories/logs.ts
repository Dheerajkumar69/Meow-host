import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { redactString } from '@meowdeploy/shared';
import { withTransaction } from '../connection.js';

export type BuildLogStream = 'stdout' | 'stderr' | 'system';

export interface BuildLogRecord {
  id: string;
  deploymentId: string;
  sequence: number;
  stream: BuildLogStream;
  line: string;
  createdAt: string;
}

export class BuildLogsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public append(input: {
    deploymentId: string;
    stream: BuildLogStream;
    line: string;
    extraSecrets?: readonly string[];
  }): BuildLogRecord {
    const id = generateId('log');
    const now = new Date().toISOString();
    const safeLine = redactString(input.line, input.extraSecrets);

    return withTransaction(this.db, () => {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS next_seq FROM build_logs WHERE deployment_id = ?')
        .get(input.deploymentId) as { next_seq: number };
      const sequence = Number(seqRow.next_seq);

      this.db
        .prepare(
          `INSERT INTO build_logs (id, deployment_id, sequence, stream, line, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.deploymentId, sequence, input.stream, safeLine, now);

      return {
        id,
        deploymentId: input.deploymentId,
        sequence,
        stream: input.stream,
        line: safeLine,
        createdAt: now,
      };
    });
  }

  public list(
    deploymentId: string,
    options: { afterSequence?: number; limit?: number } = {},
  ): BuildLogRecord[] {
    const afterSequence = options.afterSequence ?? 0;
    const limit = Math.min(Math.max(1, options.limit ?? 500), 2_000);

    const rows = this.db
      .prepare(
        `SELECT id, deployment_id, sequence, stream, line, created_at
         FROM build_logs
         WHERE deployment_id = ? AND sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(deploymentId, afterSequence, limit) as Array<{
      id: string;
      deployment_id: string;
      sequence: number;
      stream: BuildLogStream;
      line: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      deploymentId: row.deployment_id,
      sequence: Number(row.sequence),
      stream: row.stream,
      line: row.line,
      createdAt: row.created_at,
    }));
  }

  public pruneOlderThan(cutoffIso: string): number {
    const res = this.db.prepare('DELETE FROM build_logs WHERE created_at < ?').run(cutoffIso);
    return Number(res.changes);
  }
}
