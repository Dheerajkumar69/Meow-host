import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

export interface OpenDatabaseOptions {
  readOnly?: boolean;
  busyTimeoutMs?: number;
  walMode?: boolean;
}

export interface IntegrityCheckResult {
  ok: boolean;
  integrityErrors: string[];
  foreignKeyViolations: Array<{
    table: string;
    rowid: number;
    parent: string;
    fkid: number;
  }>;
}

export function isFileBackedPath(dbPath: string): boolean {
  return dbPath !== ':memory:' && !dbPath.startsWith('file::memory:');
}

export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  const readOnly = options.readOnly ?? false;
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const fileBacked = isFileBackedPath(dbPath);
  const walMode = options.walMode ?? fileBacked;

  if (fileBacked && !readOnly) {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  }

  const db = new DatabaseSync(dbPath, {
    readOnly,
    timeout: busyTimeoutMs,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
  });

  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
  db.exec('PRAGMA foreign_keys = ON;');

  if (!readOnly) {
    if (walMode && fileBacked) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -16384;');

    if (fileBacked) {
      for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(candidate)) {
          fs.chmodSync(candidate, 0o600);
        }
      }
    }
  }

  return db;
}

const transactionDepthMap = new WeakMap<DatabaseSync, number>();

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = transactionDepthMap.get(db) ?? 0;
  const isRoot = depth === 0;
  const savepointName = `sp_${depth}`;

  if (isRoot) {
    db.exec('BEGIN IMMEDIATE;');
  } else {
    db.exec(`SAVEPOINT ${savepointName};`);
  }
  transactionDepthMap.set(db, depth + 1);

  try {
    const result = fn();
    if (result instanceof Promise) {
      throw new TypeError(
        'withTransaction callback must be synchronous (node:sqlite DatabaseSync does not support async transactions).',
      );
    }
    if (isRoot) {
      db.exec('COMMIT;');
    } else {
      db.exec(`RELEASE SAVEPOINT ${savepointName};`);
    }
    return result;
  } catch (err) {
    try {
      if (isRoot) {
        if (db.isTransaction) {
          db.exec('ROLLBACK;');
        }
      } else {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
        db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      }
    } catch {
      // Preserve the original error.
    }
    throw err;
  } finally {
    if (depth === 0) {
      transactionDepthMap.delete(db);
    } else {
      transactionDepthMap.set(db, depth);
    }
  }
}

export function checkDatabaseIntegrity(db: DatabaseSync): IntegrityCheckResult {
  const integrityRows = db.prepare('PRAGMA integrity_check;').all() as Array<{
    integrity_check?: string;
  }>;
  const integrityErrors: string[] = [];
  for (const row of integrityRows) {
    const msg = row.integrity_check ?? 'unknown integrity error';
    if (msg.toLowerCase() !== 'ok') {
      integrityErrors.push(msg);
    }
  }

  const fkRows = db.prepare('PRAGMA foreign_key_check;').all() as Array<{
    table: string;
    rowid: number;
    parent: string;
    fkid: number;
  }>;

  return {
    ok: integrityErrors.length === 0 && fkRows.length === 0,
    integrityErrors,
    foreignKeyViolations: fkRows.map((row) => ({
      table: String(row.table),
      rowid: Number(row.rowid),
      parent: String(row.parent),
      fkid: Number(row.fkid),
    })),
  };
}

export function checkpointWal(
  db: DatabaseSync,
  mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE',
): void {
  db.exec(`PRAGMA wal_checkpoint(${mode});`);
}
