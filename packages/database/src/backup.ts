import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '@meowdeploy/security';
import { assertPathWithinBase, PathSecurityError } from '@meowdeploy/shared';
import { checkDatabaseIntegrity, openDatabase, type IntegrityCheckResult } from './connection.js';

export interface VerifiedBackupResult {
  path: string;
  sizeBytes: number;
  sha256: string;
  totalPages: number;
  verified: true;
  createdAt: string;
}

export interface BackupVerificationReport extends IntegrityCheckResult {
  path: string;
  sizeBytes: number;
  sha256: string;
}

function sha256File(filePath: string): string {
  const data = fs.readFileSync(filePath);
  return sha256Hex(data);
}

export function verifyBackupFile(backupPath: string): BackupVerificationReport {
  const resolved = path.resolve(backupPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Backup file does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Backup path is not a regular file: ${resolved}`);
  }

  let checkDb: DatabaseSync | null = null;
  try {
    checkDb = openDatabase(resolved, { readOnly: true, walMode: false });
    const integrity = checkDatabaseIntegrity(checkDb);
    return {
      ...integrity,
      path: resolved,
      sizeBytes: stat.size,
      sha256: sha256File(resolved),
    };
  } finally {
    checkDb?.close();
  }
}

export async function createVerifiedDatabaseBackup(
  sourceDb: DatabaseSync,
  destinationPath: string,
  allowedBaseDir: string,
): Promise<VerifiedBackupResult> {
  const safeDest = assertPathWithinBase(allowedBaseDir, destinationPath);
  const destDir = path.dirname(safeDest);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });

  const tempPath = assertPathWithinBase(
    allowedBaseDir,
    path.join(destDir, `.${path.basename(safeDest)}.tmp-${crypto.randomBytes(8).toString('hex')}`),
  );

  try {
    const totalPages = await backup(sourceDb, tempPath);
    fs.chmodSync(tempPath, 0o600);

    const report = verifyBackupFile(tempPath);
    if (!report.ok) {
      throw new Error(
        `Backup integrity verification failed: ${report.integrityErrors.join('; ')} (fk violations: ${report.foreignKeyViolations.length})`,
      );
    }

    fs.renameSync(tempPath, safeDest);
    fs.chmodSync(safeDest, 0o600);

    return {
      path: safeDest,
      sizeBytes: report.sizeBytes,
      sha256: report.sha256,
      totalPages,
      verified: true,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function restoreDatabaseFromBackup(options: {
  backupPath: string;
  targetPath: string;
  allowedBaseDir: string;
  safetyBackupDir?: string;
}): {
  restoredPath: string;
  sha256: string;
  safetyBackupPath: string | null;
} {
  const safeBackup = assertPathWithinBase(options.allowedBaseDir, options.backupPath);
  const safeTarget = assertPathWithinBase(options.allowedBaseDir, options.targetPath);

  const report = verifyBackupFile(safeBackup);
  if (!report.ok) {
    throw new Error(
      `Refusing to restore from corrupted backup: ${report.integrityErrors.join('; ')} (fk violations: ${report.foreignKeyViolations.length})`,
    );
  }

  let safetyBackupPath: string | null = null;
  if (fs.existsSync(safeTarget) && options.safetyBackupDir) {
    const safeSafetyDir = assertPathWithinBase(options.allowedBaseDir, options.safetyBackupDir);
    fs.mkdirSync(safeSafetyDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    safetyBackupPath = assertPathWithinBase(
      options.allowedBaseDir,
      path.join(safeSafetyDir, `pre-restore-${stamp}-${crypto.randomBytes(3).toString('hex')}.db`),
    );
    fs.copyFileSync(safeTarget, safetyBackupPath);
    fs.chmodSync(safetyBackupPath, 0o600);
  }

  fs.mkdirSync(path.dirname(safeTarget), { recursive: true, mode: 0o700 });
  const tempPath = assertPathWithinBase(
    options.allowedBaseDir,
    path.join(
      path.dirname(safeTarget),
      `.${path.basename(safeTarget)}.restore-${crypto.randomBytes(8).toString('hex')}`,
    ),
  );

  try {
    fs.copyFileSync(safeBackup, tempPath);
    fs.chmodSync(tempPath, 0o600);

    // Clear stale WAL/SHM sidecars before swapping in the restored DB file.
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${safeTarget}${suffix}`;
      if (fs.existsSync(sidecar)) {
        fs.unlinkSync(sidecar);
      }
    }

    fs.renameSync(tempPath, safeTarget);
    fs.chmodSync(safeTarget, 0o600);

    const verifyRestored = verifyBackupFile(safeTarget);
    if (!verifyRestored.ok) {
      throw new Error('Restored database failed post-restore integrity verification.');
    }

    return {
      restoredPath: safeTarget,
      sha256: verifyRestored.sha256,
      safetyBackupPath,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function pruneBackups(backupDir: string, keepCount: number): string[] {
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new RangeError('keepCount must be a positive integer.');
  }
  const resolvedDir = path.resolve(backupDir);
  if (!fs.existsSync(resolvedDir)) return [];

  const entries = fs
    .readdirSync(resolvedDir)
    .filter((name) => name.endsWith('.db') && !name.startsWith('.'))
    .map((name) => {
      const fullPath = assertPathWithinBase(resolvedDir, path.join(resolvedDir, name));
      const stat = fs.statSync(fullPath);
      return { fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const removed: string[] = [];
  for (const entry of entries.slice(keepCount)) {
    // Re-check boundary before deleting.
    if (!entry.fullPath.startsWith(`${resolvedDir}${path.sep}`)) {
      throw new PathSecurityError('Refusing to delete backup outside backup directory.');
    }
    fs.unlinkSync(entry.fullPath);
    removed.push(entry.fullPath);
  }
  return removed;
}
