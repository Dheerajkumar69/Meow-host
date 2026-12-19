import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { assertPathWithinBase, PathSecurityError } from '@meowdeploy/shared';
import { checkDatabaseIntegrity, openDatabase, type IntegrityCheckResult } from './connection.js';

const HASH_CHUNK_BYTES = 64 * 1024;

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

/**
 * Bounded-memory synchronous SHA-256 hash using a fixed 64 KiB read buffer.
 */
export function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Async streaming SHA-256 hash for large files and archives.
 */
export async function sha256FileStream(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: HASH_CHUNK_BYTES });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function assertRegularNonSymlink(filePath: string, label: string): fs.Stats {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`${label} does not exist: ${resolved}`);
  }
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) {
    throw new PathSecurityError(`Refusing to follow symlink for ${label}: ${resolved}`);
  }
  if (!lstat.isFile()) {
    throw new Error(`${label} is not a regular file: ${resolved}`);
  }
  return lstat;
}

export function verifyBackupFile(backupPath: string): BackupVerificationReport {
  const resolved = path.resolve(backupPath);
  const stat = assertRegularNonSymlink(resolved, 'Backup file');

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
  assertRegularNonSymlink(safeBackup, 'Backup file');
  if (fs.existsSync(safeTarget)) {
    const targetLstat = fs.lstatSync(safeTarget);
    if (targetLstat.isSymbolicLink()) {
      throw new PathSecurityError(`Refusing to overwrite symlinked database target: ${safeTarget}`);
    }
  }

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
    .flatMap((name) => {
      const fullPath = assertPathWithinBase(resolvedDir, path.join(resolvedDir, name));
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return [];
      return [{ fullPath, mtimeMs: stat.mtimeMs }];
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
