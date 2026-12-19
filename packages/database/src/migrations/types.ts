import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  /** Set to false only for SQLite table-rebuild migrations; FK check runs before commit. */
  foreignKeys?: boolean;
  upSql: string;
  downSql: string;
  up?(db: DatabaseSync): void;
  down?(db: DatabaseSync): void;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
  executionMs: number;
}
