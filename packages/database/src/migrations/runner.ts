import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '@meowdeploy/security';
import { createVerifiedDatabaseBackup } from '../backup.js';
import { isFileBackedPath, withTransaction } from '../connection.js';
import type { AppliedMigrationRecord, Migration } from './types.js';

const MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    execution_ms INTEGER NOT NULL
  );
`;

export function computeMigrationChecksum(migration: Migration): string {
  return sha256Hex(`${migration.version}:${migration.name}:${migration.upSql}:${migration.downSql}`);
}

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(MIGRATIONS_TABLE_SQL);
}

export function getAppliedMigrations(db: DatabaseSync): AppliedMigrationRecord[] {
  ensureMigrationsTable(db);
  const rows = db
    .prepare(
      'SELECT version, name, checksum, applied_at, execution_ms FROM schema_migrations ORDER BY version ASC',
    )
    .all() as Array<{
    version: number;
    name: string;
    checksum: string;
    applied_at: string;
    execution_ms: number;
  }>;

  return rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    checksum: String(row.checksum),
    appliedAt: String(row.applied_at),
    executionMs: Number(row.execution_ms),
  }));
}

function hasExistingUserTables(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'`,
    )
    .get() as { count: number };
  return Number(row.count) > 0;
}

function validateMigrationsList(migrations: readonly Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const seen = new Set<number>();
  for (const m of sorted) {
    if (!Number.isInteger(m.version) || m.version < 1) {
      throw new Error(`Invalid migration version: ${m.version}`);
    }
    if (seen.has(m.version)) {
      throw new Error(`Duplicate migration version: ${m.version}`);
    }
    seen.add(m.version);
  }
  return sorted;
}

export interface RunMigrationsOptions {
  db: DatabaseSync;
  migrations: readonly Migration[];
  dbPath?: string;
  backupDir?: string;
  backupBaseDir?: string;
}

export interface RunMigrationsResult {
  appliedVersions: number[];
  backupPath: string | null;
}

export async function runMigrations(
  options: RunMigrationsOptions,
): Promise<RunMigrationsResult> {
  const { db } = options;
  const sorted = validateMigrationsList(options.migrations);
  ensureMigrationsTable(db);

  const applied = getAppliedMigrations(db);
  const appliedMap = new Map<number, AppliedMigrationRecord>(
    applied.map((row) => [row.version, row]),
  );

  // Verify checksums of every previously applied migration.
  for (const migration of sorted) {
    const existing = appliedMap.get(migration.version);
    if (!existing) continue;
    const expectedChecksum = computeMigrationChecksum(migration);
    if (existing.checksum !== expectedChecksum) {
      throw new Error(
        `Migration checksum mismatch for v${migration.version} (${migration.name}). Applied migration has been modified.`,
      );
    }
  }

  const pending = sorted.filter((m) => !appliedMap.has(m.version));
  if (pending.length === 0) {
    return { appliedVersions: [], backupPath: null };
  }

  // Backup-before-migrate on file-backed DBs that already have user tables.
  let backupPath: string | null = null;
  if (
    options.dbPath &&
    isFileBackedPath(options.dbPath) &&
    options.backupDir &&
    hasExistingUserTables(db)
  ) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `pre-migrate-${stamp}-${crypto.randomBytes(3).toString('hex')}.db`;
    const baseDir = options.backupBaseDir ?? options.backupDir;
    const result = await createVerifiedDatabaseBackup(
      db,
      path.join(options.backupDir, filename),
      baseDir,
    );
    backupPath = result.path;
  }

  const appliedVersions: number[] = [];
  for (const migration of pending) {
    const checksum = computeMigrationChecksum(migration);
    const startMs = Date.now();
    const disableFk = migration.foreignKeys === false;

    if (disableFk) {
      db.exec('PRAGMA foreign_keys = OFF;');
    }

    try {
      withTransaction(db, () => {
        if (migration.upSql.trim()) {
          db.exec(migration.upSql);
        }
        migration.up?.(db);

        if (disableFk) {
          const fkViolations = db.prepare('PRAGMA foreign_key_check;').all();
          if (fkViolations.length > 0) {
            throw new Error(
              `Migration v${migration.version} (${migration.name}) introduced ${fkViolations.length} foreign key violation(s).`,
            );
          }
        }

        const executionMs = Date.now() - startMs;
        db.prepare(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at, execution_ms)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          migration.version,
          migration.name,
          checksum,
          new Date().toISOString(),
          executionMs,
        );
      });
      appliedVersions.push(migration.version);
    } finally {
      if (disableFk) {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  return { appliedVersions, backupPath };
}

export async function rollbackToVersion(options: {
  db: DatabaseSync;
  migrations: readonly Migration[];
  targetVersion: number;
  dbPath?: string;
  backupDir?: string;
  backupBaseDir?: string;
}): Promise<{ rolledBackVersions: number[]; backupPath: string | null }> {
  const { db, targetVersion } = options;
  const sorted = validateMigrationsList(options.migrations);
  const byVersion = new Map<number, Migration>(sorted.map((m) => [m.version, m]));

  const applied = getAppliedMigrations(db);
  const toRollback = applied
    .filter((row) => row.version > targetVersion)
    .sort((a, b) => b.version - a.version);

  if (toRollback.length === 0) {
    return { rolledBackVersions: [], backupPath: null };
  }

  let backupPath: string | null = null;
  if (options.dbPath && isFileBackedPath(options.dbPath) && options.backupDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `pre-rollback-${stamp}-${crypto.randomBytes(3).toString('hex')}.db`;
    const baseDir = options.backupBaseDir ?? options.backupDir;
    const result = await createVerifiedDatabaseBackup(
      db,
      path.join(options.backupDir, filename),
      baseDir,
    );
    backupPath = result.path;
  }

  const rolledBackVersions: number[] = [];
  for (const record of toRollback) {
    const migration = byVersion.get(record.version);
    if (!migration) {
      throw new Error(
        `Cannot roll back unknown migration v${record.version} (${record.name}).`,
      );
    }
    const disableFk = migration.foreignKeys === false;
    if (disableFk) db.exec('PRAGMA foreign_keys = OFF;');

    try {
      withTransaction(db, () => {
        if (migration.downSql.trim()) {
          db.exec(migration.downSql);
        }
        migration.down?.(db);
        db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(record.version);
      });
      rolledBackVersions.push(record.version);
    } finally {
      if (disableFk) db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  return { rolledBackVersions, backupPath };
}
