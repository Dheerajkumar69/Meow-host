import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createVerifiedDatabaseBackup,
  restoreDatabaseFromBackup,
  sha256FileStream,
  verifyBackupFile,
  type BackupKind,
  type BackupRecord,
  type DatabaseContext,
} from '@meowdeploy/database';
import { extractArchiveSafely } from '@meowdeploy/git-provider';
import type { Logger } from '@meowdeploy/logging';
import { constantTimeEqual, generateId } from '@meowdeploy/security';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  ConflictError,
  ensureAppDirectories,
  ensurePlatformDirectories,
  getPlatformPaths,
  NotFoundError,
  PathSecurityError,
  ValidationError,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';
import {
  createSafeTarGzArchive,
  verifyTarGzArchive,
  type ArchivedFileEntry,
} from './tar-archive.js';

export const BACKUP_MANIFEST_FILENAME = 'manifest.json';
export const BACKUP_MANIFEST_VERSION = 1;

export interface FullBackupManifest {
  manifestVersion: number;
  platformVersion: string;
  createdAt: string;
  includesDatabase: boolean;
  includesVolumes: boolean;
  includesConfig: boolean;
  includesCertificates: boolean;
  /** Always false by design: encryption keyring is kept outside backup bundles. */
  includesEncryptionKey: false;
  warning: string;
  files: ArchivedFileEntry[];
}

export interface BackupServiceOptions {
  homeDir: string;
  dbContext: DatabaseContext;
  platformVersion?: string;
  logger?: Logger;
  eventBus?: TypedEventBus<PlatformEventMap>;
  maxArchiveBytes?: number;
  maxArchiveEntries?: number;
  now?: () => Date;
}

export interface BackupVerificationOutcome {
  backup: BackupRecord;
  ok: boolean;
  sha256: string;
  sizeBytes: number;
  errors: string[];
  manifest?: FullBackupManifest;
}

export interface RetentionPolicyOptions {
  keepDatabase: number;
  keepVolume: number;
  keepFull: number;
  maxAgeDays?: number;
}

export interface RetentionPruneResult {
  removed: Array<{ id: string; kind: BackupKind; filePath: string; reason: string }>;
  skipped: Array<{ id: string; kind: BackupKind; reason: string }>;
}

export interface MetadataExportPayload {
  exportVersion: 1;
  exportedAt: string;
  platformVersion: string;
  redactionNotice: string;
  projects: Array<{ id: string; name: string; slug: string; createdAt: string }>;
  applications: Array<{
    id: string;
    projectId: string;
    name: string;
    slug: string;
    type: string;
    runtimeId: string | null;
    createdAt: string;
  }>;
  domains: Array<{
    id: string;
    applicationId: string;
    hostname: string;
    isPrimary: boolean;
    dnsStatus: string;
    routingStatus: string;
  }>;
  volumes: Array<{
    id: string;
    applicationId: string;
    name: string;
    relativePath: string;
    sizeBytes: number;
  }>;
  jobs: Array<{
    id: string;
    applicationId: string | null;
    name: string;
    cronExpression: string | null;
    timezone: string;
    enabled: boolean;
  }>;
  backups: Array<{
    id: string;
    kind: BackupKind;
    targetId: string | null;
    sizeBytes: number;
    sha256: string | null;
    status: string;
    createdAt: string;
    verifiedAt: string | null;
  }>;
}

function makeStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

function copyDirContained(
  srcDir: string,
  destDir: string,
  allowedSrcRoot: string,
  excludeNames: ReadonlySet<string> = new Set(),
): void {
  if (!fs.existsSync(srcDir)) return;
  const srcLstat = fs.lstatSync(srcDir);
  if (srcLstat.isSymbolicLink() || !srcLstat.isDirectory()) return;

  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(srcDir).sort((a, b) => a.localeCompare(b))) {
    if (excludeNames.has(name)) continue;
    const srcEntry = path.join(srcDir, name);
    const destEntry = path.join(destDir, name);
    const lstat = fs.lstatSync(srcEntry);

    if (lstat.isSymbolicLink()) {
      const target = fs.readlinkSync(srcEntry);
      if (path.isAbsolute(target) || target.includes('\0') || target.includes('\\')) {
        continue;
      }
      const resolved = path.resolve(path.dirname(srcEntry), target);
      try {
        assertPathWithinBase(allowedSrcRoot, resolved);
      } catch {
        continue;
      }
      fs.symlinkSync(target, destEntry);
      continue;
    }

    if (lstat.isDirectory()) {
      copyDirContained(srcEntry, destEntry, allowedSrcRoot, excludeNames);
      continue;
    }

    if (lstat.isFile()) {
      fs.copyFileSync(srcEntry, destEntry);
      fs.chmodSync(destEntry, (lstat.mode & 0o0700) | 0o0600);
    }
  }
}

function safeRemoveDir(dirPath: string, allowedBaseDir: string): void {
  if (!fs.existsSync(dirPath)) return;
  const safe = assertPathWithinBase(allowedBaseDir, dirPath);
  const resolvedBase = path.resolve(allowedBaseDir);
  if (safe === resolvedBase) {
    throw new PathSecurityError('Refusing to remove base directory itself.');
  }
  fs.rmSync(safe, { recursive: true, force: true });
}

function safeUnlinkFile(filePath: string, allowedBaseDir: string): void {
  if (!fs.existsSync(filePath)) return;
  const safe = assertPathWithinBase(allowedBaseDir, filePath);
  const lstat = fs.lstatSync(safe);
  if (lstat.isSymbolicLink()) {
    throw new PathSecurityError(`Refusing to follow/unlink symlinked file: ${safe}`);
  }
  fs.unlinkSync(safe);
}

export class BackupService {
  private readonly homeDir: string;
  private readonly dbContext: DatabaseContext;
  private readonly platformVersion: string;
  private readonly logger: Logger | undefined;
  private readonly eventBus: TypedEventBus<PlatformEventMap> | undefined;
  private readonly maxArchiveBytes: number;
  private readonly maxArchiveEntries: number;
  private readonly now: () => Date;

  constructor(options: BackupServiceOptions) {
    this.homeDir = path.resolve(options.homeDir);
    this.dbContext = options.dbContext;
    this.platformVersion = options.platformVersion ?? '0.1.0';
    this.logger = options.logger?.child('backup');
    this.eventBus = options.eventBus;
    this.maxArchiveBytes = options.maxArchiveBytes ?? 2 * 1024 * 1024 * 1024;
    this.maxArchiveEntries = options.maxArchiveEntries ?? 100_000;
    this.now = options.now ?? (() => new Date());
    ensurePlatformDirectories(this.homeDir);
  }

  private emitStatus(backup: BackupRecord, error?: string): void {
    this.eventBus?.emit('backup.status_changed', {
      backupId: backup.id,
      kind: backup.kind,
      status: backup.status,
      sizeBytes: backup.sizeBytes,
      ...(error ? { error } : {}),
      timestamp: this.now().toISOString(),
    });
  }

  private getBackupSubdir(kind: BackupKind): string {
    const paths = getPlatformPaths(this.homeDir);
    const dir = path.join(paths.backups, kind);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
  }

  public async createDatabaseBackup(input: {
    createdBy?: string | null;
    notes?: string | null;
    destinationPath?: string;
  } = {}): Promise<BackupRecord> {
    const paths = getPlatformPaths(this.homeDir);
    const id = generateId('bkp');
    const stamp = makeStamp(this.now());
    const destDir = this.getBackupSubdir('database');
    const filePath = input.destinationPath
      ? assertPathWithinBase(paths.root, input.destinationPath)
      : assertPathWithinBase(paths.backups, path.join(destDir, `platform-${stamp}-${id}.db`));

    const record = this.dbContext.repos.backups.create({
      id,
      kind: 'database',
      targetId: null,
      filePath,
      status: 'creating',
      notes: input.notes ?? null,
      createdBy: input.createdBy ?? null,
      createdAt: this.now().toISOString(),
    });
    this.emitStatus(record);

    try {
      const result = await createVerifiedDatabaseBackup(
        this.dbContext.db,
        filePath,
        paths.root,
      );
      const updated = this.dbContext.repos.backups.markVerified(id, {
        sizeBytes: result.sizeBytes,
        sha256: result.sha256,
        verifiedAt: result.createdAt,
      });
      this.logger?.info('backup.database_created', {
        backupId: id,
        sizeBytes: result.sizeBytes,
        sha256: result.sha256.slice(0, 16),
      });
      this.emitStatus(updated);
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.dbContext.repos.backups.markFailed(id, message);
      this.logger?.error('backup.database_failed', { backupId: id, message });
      this.emitStatus(failed, message);
      throw err;
    }
  }

  public async createVolumeBackup(input: {
    applicationId: string;
    volumeId?: string | null;
    createdBy?: string | null;
    notes?: string | null;
  }): Promise<BackupRecord> {
    const appRecord = this.dbContext.repos.applications.findById(input.applicationId);
    if (!appRecord) {
      throw new NotFoundError('Application', input.applicationId);
    }

    const appPaths = ensureAppDirectories(this.homeDir, appRecord.id);
    let sourceDir = appPaths.shared;
    let targetId = appRecord.id;
    let label = appRecord.id;

    if (input.volumeId) {
      const vol = this.dbContext.repos.volumes.findById(input.volumeId);
      if (!vol || vol.applicationId !== appRecord.id) {
        throw new NotFoundError('Persistent volume', input.volumeId);
      }
      sourceDir = assertPathWithinBase(appPaths.shared, path.join(appPaths.shared, vol.relativePath));
      if (!fs.existsSync(sourceDir)) {
        fs.mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
      }
      targetId = vol.id;
      label = `${appRecord.id}-${assertSafeIdentifier(vol.name, 'volume name')}`;
    }

    const paths = getPlatformPaths(this.homeDir);
    const id = generateId('bkp');
    const stamp = makeStamp(this.now());
    const destDir = this.getBackupSubdir('volume');
    const archivePath = assertPathWithinBase(
      paths.backups,
      path.join(destDir, `volume-${label}-${stamp}-${id}.tar.gz`),
    );

    const record = this.dbContext.repos.backups.create({
      id,
      kind: 'volume',
      targetId,
      filePath: archivePath,
      status: 'creating',
      notes: input.notes ?? null,
      createdBy: input.createdBy ?? null,
      createdAt: this.now().toISOString(),
    });
    this.emitStatus(record);

    try {
      const archived = await createSafeTarGzArchive(sourceDir, archivePath, paths.backups, {
        symlinkPolicy: 'contained_only',
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });

      const verified = await verifyTarGzArchive(archivePath, paths.backups, {
        expectedSha256: archived.sha256,
        symlinkPolicy: 'contained_only',
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });
      if (!verified.ok) {
        throw new Error(`Volume backup archive failed verification: ${verified.errors.join('; ')}`);
      }

      const updated = this.dbContext.repos.backups.markVerified(id, {
        sizeBytes: archived.sizeBytes,
        sha256: archived.sha256,
        verifiedAt: this.now().toISOString(),
      });
      this.logger?.info('backup.volume_created', {
        backupId: id,
        applicationId: appRecord.id,
        volumeId: input.volumeId ?? null,
        sizeBytes: archived.sizeBytes,
        entryCount: archived.entryCount,
      });
      this.emitStatus(updated);
      return updated;
    } catch (err) {
      safeUnlinkFile(archivePath, paths.backups);
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.dbContext.repos.backups.markFailed(id, message);
      this.logger?.error('backup.volume_failed', { backupId: id, message });
      this.emitStatus(failed, message);
      throw err;
    }
  }

  public async createFullBackup(input: {
    createdBy?: string | null;
    notes?: string | null;
    includeVolumes?: boolean;
    includeConfig?: boolean;
    includeCertificates?: boolean;
    destinationPath?: string;
  } = {}): Promise<{ backup: BackupRecord; manifest: FullBackupManifest }> {
    const includeVolumes = input.includeVolumes !== false;
    const includeConfig = input.includeConfig !== false;
    const includeCertificates = input.includeCertificates !== false;

    const paths = getPlatformPaths(this.homeDir);
    const id = generateId('bkp');
    const stamp = makeStamp(this.now());
    const destDir = this.getBackupSubdir('full');
    const archivePath = input.destinationPath
      ? assertPathWithinBase(paths.root, input.destinationPath)
      : assertPathWithinBase(paths.backups, path.join(destDir, `full-${stamp}-${id}.tar.gz`));

    const stagingDir = path.join(paths.temp, `.backup-staging-${id}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

    const record = this.dbContext.repos.backups.create({
      id,
      kind: 'full',
      targetId: null,
      filePath: archivePath,
      status: 'creating',
      notes: input.notes ?? null,
      createdBy: input.createdBy ?? null,
      createdAt: this.now().toISOString(),
    });
    this.emitStatus(record);

    try {
      // 1. Online verified SQLite database snapshot (never raw copy a live WAL database).
      const dbStageDir = path.join(stagingDir, 'database');
      fs.mkdirSync(dbStageDir, { recursive: true, mode: 0o700 });
      const dbSnapshotPath = path.join(dbStageDir, 'platform.db');
      await createVerifiedDatabaseBackup(this.dbContext.db, dbSnapshotPath, stagingDir);

      // 2. Application shared/ persistent volumes.
      if (includeVolumes && fs.existsSync(paths.apps)) {
        const volumesStageDir = path.join(stagingDir, 'volumes');
        for (const appEntry of fs.readdirSync(paths.apps).sort((a, b) => a.localeCompare(b))) {
          const appRoot = path.join(paths.apps, appEntry);
          const lstat = fs.lstatSync(appRoot);
          if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
          const sharedDir = path.join(appRoot, 'shared');
          if (fs.existsSync(sharedDir) && !fs.lstatSync(sharedDir).isSymbolicLink()) {
            copyDirContained(sharedDir, path.join(volumesStageDir, appEntry), sharedDir);
          }
        }
      }

      // 3. Config directory (explicitly excluding any key files or encryption dirs).
      if (includeConfig && fs.existsSync(paths.config)) {
        copyDirContained(
          paths.config,
          path.join(stagingDir, 'config'),
          paths.config,
          new Set(['encryption', 'keyring.json', 'setup-token']),
        );
      }

      // 4. Certificates directory (0600 inside tar.gz).
      if (includeCertificates && fs.existsSync(paths.certificates)) {
        copyDirContained(
          paths.certificates,
          path.join(stagingDir, 'certificates'),
          paths.certificates,
        );
      }

      // Compute file hashes for manifest BEFORE creating final archive.
      const manifestFiles: ArchivedFileEntry[] = [];
      const hashWalk = async (dir: string, relPrefix: string): Promise<void> => {
        for (const name of fs.readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
          const full = path.join(dir, name);
          const rel = relPrefix ? `${relPrefix}/${name}` : name;
          const st = fs.lstatSync(full);
          if (st.isDirectory()) {
            await hashWalk(full, rel);
          } else if (st.isFile()) {
            manifestFiles.push({
              path: rel,
              sizeBytes: st.size,
              sha256: await sha256FileStream(full),
            });
          }
        }
      };
      await hashWalk(stagingDir, '');

      const manifest: FullBackupManifest = {
        manifestVersion: BACKUP_MANIFEST_VERSION,
        platformVersion: this.platformVersion,
        createdAt: this.now().toISOString(),
        includesDatabase: true,
        includesVolumes: includeVolumes,
        includesConfig: includeConfig,
        includesCertificates: includeCertificates,
        includesEncryptionKey: false,
        warning:
          'Encryption keyring (data/encryption/keyring.json) is intentionally excluded. Back it up separately in a secure offline location.',
        files: manifestFiles,
      };

      const manifestPath = path.join(stagingDir, BACKUP_MANIFEST_FILENAME);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

      const archived = await createSafeTarGzArchive(stagingDir, archivePath, paths.root, {
        symlinkPolicy: 'contained_only',
        excludeRelativePaths: ['encryption', 'keyring.json'],
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });

      const verified = await verifyTarGzArchive(archivePath, paths.root, {
        expectedSha256: archived.sha256,
        symlinkPolicy: 'contained_only',
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });
      if (!verified.ok) {
        throw new Error(`Full backup archive failed verification: ${verified.errors.join('; ')}`);
      }

      const updated = this.dbContext.repos.backups.markVerified(id, {
        sizeBytes: archived.sizeBytes,
        sha256: archived.sha256,
        verifiedAt: this.now().toISOString(),
      });
      this.logger?.info('backup.full_created', {
        backupId: id,
        sizeBytes: archived.sizeBytes,
        fileCount: manifestFiles.length,
        includesEncryptionKey: false,
      });
      this.emitStatus(updated);
      return { backup: updated, manifest };
    } catch (err) {
      safeUnlinkFile(archivePath, paths.root);
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.dbContext.repos.backups.markFailed(id, message);
      this.logger?.error('backup.full_failed', { backupId: id, message });
      this.emitStatus(failed, message);
      throw err;
    } finally {
      safeRemoveDir(stagingDir, paths.temp);
    }
  }

  public async verifyBackup(backupId: string): Promise<BackupVerificationOutcome> {
    const record = this.dbContext.repos.backups.findById(backupId);
    if (!record) {
      throw new NotFoundError('Backup', backupId);
    }

    const paths = getPlatformPaths(this.homeDir);
    const errors: string[] = [];
    let sha256 = '';
    let sizeBytes = 0;
    let manifest: FullBackupManifest | undefined;

    try {
      const safePath = assertPathWithinBase(paths.root, record.filePath);
      if (!fs.existsSync(safePath)) {
        errors.push(`Backup file is missing: ${safePath}`);
      } else {
        const lstat = fs.lstatSync(safePath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          errors.push('Backup file path is a symlink or not a regular file.');
        } else if (record.kind === 'database') {
          const report = verifyBackupFile(safePath);
          sha256 = report.sha256;
          sizeBytes = report.sizeBytes;
          if (!report.ok) {
            errors.push(...report.integrityErrors);
            if (report.foreignKeyViolations.length > 0) {
              errors.push(`${report.foreignKeyViolations.length} foreign key violation(s).`);
            }
          }
          if (record.sha256 && !constantTimeEqual(sha256, record.sha256.toLowerCase())) {
            errors.push('Recorded SHA-256 mismatch (file may be tampered or corrupted).');
          }
        } else {
          const tarReport = await verifyTarGzArchive(safePath, paths.root, {
            ...(record.sha256 ? { expectedSha256: record.sha256 } : {}),
            symlinkPolicy: 'contained_only',
            maxEntries: this.maxArchiveEntries,
            maxFileBytes: this.maxArchiveBytes,
            maxTotalBytes: this.maxArchiveBytes,
          });
          sha256 = tarReport.sha256;
          sizeBytes = tarReport.sizeBytes;
          errors.push(...tarReport.errors);

          if (record.kind === 'full' && tarReport.ok) {
            const verifyStage = path.join(
              paths.temp,
              `.verify-${record.id}-${crypto.randomBytes(4).toString('hex')}`,
            );
            fs.mkdirSync(verifyStage, { recursive: true, mode: 0o700 });
            try {
              await extractArchiveSafely(safePath, verifyStage, paths.temp, {
                format: 'tar.gz',
                symlinkPolicy: 'contained_only',
                maxEntries: this.maxArchiveEntries,
                maxFileBytes: this.maxArchiveBytes,
                maxTotalBytes: this.maxArchiveBytes,
              });
              const manifestPath = assertPathWithinBase(
                verifyStage,
                path.join(verifyStage, BACKUP_MANIFEST_FILENAME),
              );
              if (!fs.existsSync(manifestPath)) {
                errors.push('Full backup bundle is missing manifest.json.');
              } else {
                const parsed = JSON.parse(
                  fs.readFileSync(manifestPath, 'utf8'),
                ) as FullBackupManifest;
                manifest = parsed;
                if (parsed.includesEncryptionKey) {
                  errors.push('Full backup bundle unexpectedly claims to contain encryption keys.');
                }
                for (const entry of parsed.files) {
                  if (entry.path.includes('encryption/') || entry.path.endsWith('keyring.json')) {
                    errors.push(`Forbidden key file detected in bundle: ${entry.path}`);
                    continue;
                  }
                  const entryPath = assertPathWithinBase(
                    verifyStage,
                    path.join(verifyStage, entry.path),
                  );
                  if (!fs.existsSync(entryPath)) {
                    errors.push(`Manifest file missing from bundle: ${entry.path}`);
                    continue;
                  }
                  const actualHash = await sha256FileStream(entryPath);
                  if (!constantTimeEqual(actualHash, entry.sha256.toLowerCase())) {
                    errors.push(`Manifest hash mismatch for '${entry.path}'.`);
                  }
                }
                const dbPath = path.join(verifyStage, 'database', 'platform.db');
                if (fs.existsSync(dbPath)) {
                  const dbCheck = verifyBackupFile(dbPath);
                  if (!dbCheck.ok) {
                    errors.push(...dbCheck.integrityErrors);
                  }
                } else if (parsed.includesDatabase) {
                  errors.push('Full backup manifest expects database/platform.db, but it is missing.');
                }
              }
            } finally {
              safeRemoveDir(verifyStage, paths.temp);
            }
          }
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    const ok = errors.length === 0;
    const updated = ok
      ? this.dbContext.repos.backups.markVerified(record.id, {
          sizeBytes,
          sha256,
          verifiedAt: this.now().toISOString(),
        })
      : this.dbContext.repos.backups.markFailed(
          record.id,
          errors.join('; ').slice(0, 1000),
        );

    this.emitStatus(updated, ok ? undefined : errors.join('; '));
    return {
      backup: updated,
      ok,
      sha256,
      sizeBytes,
      errors,
      ...(manifest ? { manifest } : {}),
    };
  }

  public async restoreVolumeBackup(input: {
    backupId: string;
    createSafetyBackup?: boolean;
  }): Promise<{
    backup: BackupRecord;
    restoredPath: string;
    safetyBackupId: string | null;
  }> {
    const record = this.dbContext.repos.backups.findById(input.backupId);
    if (!record) throw new NotFoundError('Backup', input.backupId);
    if (record.kind !== 'volume') {
      throw new ValidationError(`Backup '${record.id}' is of kind '${record.kind}', not 'volume'.`);
    }

    const verification = await this.verifyBackup(record.id);
    if (!verification.ok) {
      throw new ValidationError(
        `Refusing to restore invalid volume backup: ${verification.errors.join('; ')}`,
      );
    }

    // Determine target app and optional subpath from targetId.
    let applicationId: string;
    let relativeSubpath: string | null = null;
    const maybeVol = record.targetId
      ? this.dbContext.repos.volumes.findById(record.targetId)
      : null;

    if (maybeVol) {
      applicationId = maybeVol.applicationId;
      relativeSubpath = maybeVol.relativePath;
    } else if (record.targetId) {
      applicationId = record.targetId;
    } else {
      throw new ValidationError(`Volume backup '${record.id}' has no target application/volume ID.`);
    }

    const appPaths = ensureAppDirectories(this.homeDir, applicationId);
    const targetDir = relativeSubpath
      ? assertPathWithinBase(appPaths.shared, path.join(appPaths.shared, relativeSubpath))
      : appPaths.shared;

    let safetyBackupId: string | null = null;
    if (input.createSafetyBackup !== false && fs.existsSync(targetDir)) {
      const safety = await this.createVolumeBackup({
        applicationId,
        ...(maybeVol ? { volumeId: maybeVol.id } : {}),
        notes: `Pre-restore safety backup before restoring ${record.id}`,
      });
      safetyBackupId = safety.id;
    }

    const paths = getPlatformPaths(this.homeDir);
    const parentDir = path.dirname(targetDir);
    const stageDir = path.join(
      parentDir,
      `.restore-stage-${crypto.randomBytes(6).toString('hex')}`,
    );
    const oldDir = path.join(
      parentDir,
      `.restore-prev-${crypto.randomBytes(6).toString('hex')}`,
    );
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

    try {
      await extractArchiveSafely(record.filePath, stageDir, paths.apps, {
        format: 'tar.gz',
        symlinkPolicy: 'contained_only',
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });

      const hadExisting = fs.existsSync(targetDir);
      if (hadExisting) {
        fs.renameSync(targetDir, oldDir);
      }
      try {
        fs.renameSync(stageDir, targetDir);
        fs.chmodSync(targetDir, 0o700);
      } catch (swapErr) {
        if (hadExisting && fs.existsSync(oldDir) && !fs.existsSync(targetDir)) {
          fs.renameSync(oldDir, targetDir);
        }
        throw swapErr;
      }

      if (hadExisting) {
        safeRemoveDir(oldDir, paths.apps);
      }

      const updated = this.dbContext.repos.backups.markRestored(record.id);
      this.emitStatus(updated);
      this.logger?.info('backup.volume_restored', {
        backupId: record.id,
        targetDir,
        safetyBackupId,
      });

      return { backup: updated, restoredPath: targetDir, safetyBackupId };
    } finally {
      safeRemoveDir(stageDir, paths.apps);
    }
  }

  public async restoreFullBackupOffline(input: {
    backupId?: string;
    archivePath?: string;
    expectedSha256?: string;
    targetHomeDir?: string;
    restoreDatabase?: boolean;
    restoreVolumes?: boolean;
    restoreConfig?: boolean;
    restoreCertificates?: boolean;
  }): Promise<{
    restoredHomeDir: string;
    databaseRestored: boolean;
    volumesRestored: number;
    configRestored: boolean;
    certificatesRestored: boolean;
    safetyDatabaseBackupPath: string | null;
  }> {
    const paths = getPlatformPaths(this.homeDir);
    let archivePath: string;
    let expectedSha256 = input.expectedSha256;

    if (input.backupId) {
      const record = this.dbContext.repos.backups.findById(input.backupId);
      if (!record) throw new NotFoundError('Backup', input.backupId);
      if (record.kind !== 'full') {
        throw new ValidationError(`Backup '${record.id}' is not a full backup bundle.`);
      }
      const outcome = await this.verifyBackup(record.id);
      if (!outcome.ok) {
        throw new ValidationError(
          `Refusing to restore invalid full backup: ${outcome.errors.join('; ')}`,
        );
      }
      archivePath = record.filePath;
      expectedSha256 = outcome.sha256;
    } else if (input.archivePath) {
      archivePath = path.resolve(input.archivePath);
      const report = await verifyTarGzArchive(archivePath, path.dirname(archivePath), {
        ...(expectedSha256 ? { expectedSha256 } : {}),
        symlinkPolicy: 'contained_only',
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });
      if (!report.ok) {
        throw new ValidationError(`Refusing to restore invalid bundle: ${report.errors.join('; ')}`);
      }
      expectedSha256 = report.sha256;
    } else {
      throw new ValidationError('Either backupId or archivePath is required.');
    }

    const targetHome = path.resolve(input.targetHomeDir ?? this.homeDir);
    const targetPaths = ensurePlatformDirectories(targetHome);
    const stageDir = path.join(
      paths.temp,
      `.full-restore-${crypto.randomBytes(6).toString('hex')}`,
    );
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

    try {
      await extractArchiveSafely(archivePath, stageDir, paths.temp, {
        format: 'tar.gz',
        symlinkPolicy: 'contained_only',
        maxEntries: this.maxArchiveEntries,
        maxFileBytes: this.maxArchiveBytes,
        maxTotalBytes: this.maxArchiveBytes,
      });

      const manifestPath = assertPathWithinBase(
        stageDir,
        path.join(stageDir, BACKUP_MANIFEST_FILENAME),
      );
      if (!fs.existsSync(manifestPath)) {
        throw new ValidationError('Full backup bundle is missing manifest.json.');
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as FullBackupManifest;
      for (const entry of manifest.files) {
        const entryPath = assertPathWithinBase(stageDir, path.join(stageDir, entry.path));
        if (!fs.existsSync(entryPath)) {
          throw new ValidationError(`Full backup bundle missing file: ${entry.path}`);
        }
        const actualHash = await sha256FileStream(entryPath);
        if (!constantTimeEqual(actualHash, entry.sha256.toLowerCase())) {
          throw new ValidationError(`Manifest SHA-256 mismatch for '${entry.path}'.`);
        }
      }

      let databaseRestored = false;
      let safetyDatabaseBackupPath: string | null = null;
      const stagedDb = path.join(stageDir, 'database', 'platform.db');
      if (input.restoreDatabase !== false && fs.existsSync(stagedDb)) {
        const incomingDb = assertPathWithinBase(
          targetPaths.root,
          path.join(
            targetPaths.databaseBackups,
            `.restore-incoming-${crypto.randomBytes(6).toString('hex')}.db`,
          ),
        );
        fs.copyFileSync(stagedDb, incomingDb);
        fs.chmodSync(incomingDb, 0o600);
        try {
          const res = restoreDatabaseFromBackup({
            backupPath: incomingDb,
            targetPath: targetPaths.databaseFile,
            allowedBaseDir: targetPaths.root,
            safetyBackupDir: targetPaths.databaseBackups,
          });
          databaseRestored = true;
          safetyDatabaseBackupPath = res.safetyBackupPath;
        } finally {
          if (fs.existsSync(incomingDb)) fs.unlinkSync(incomingDb);
        }
      }

      let volumesRestored = 0;
      const stagedVolumes = path.join(stageDir, 'volumes');
      if (input.restoreVolumes !== false && fs.existsSync(stagedVolumes)) {
        for (const appId of fs.readdirSync(stagedVolumes).sort((a, b) => a.localeCompare(b))) {
          const safeAppId = assertSafeIdentifier(appId, 'appId');
          const srcShared = path.join(stagedVolumes, safeAppId);
          if (!fs.lstatSync(srcShared).isDirectory()) continue;
          const appPaths = ensureAppDirectories(targetHome, safeAppId);
          copyDirContained(srcShared, appPaths.shared, stagedVolumes);
          volumesRestored += 1;
        }
      }

      let configRestored = false;
      const stagedConfig = path.join(stageDir, 'config');
      if (input.restoreConfig !== false && fs.existsSync(stagedConfig)) {
        copyDirContained(stagedConfig, targetPaths.config, stagedConfig);
        configRestored = true;
      }

      let certificatesRestored = false;
      const stagedCerts = path.join(stageDir, 'certificates');
      if (input.restoreCertificates !== false && fs.existsSync(stagedCerts)) {
        copyDirContained(stagedCerts, targetPaths.certificates, stagedCerts);
        certificatesRestored = true;
      }

      if (input.backupId) {
        this.dbContext.repos.backups.markRestored(input.backupId);
      }

      return {
        restoredHomeDir: targetHome,
        databaseRestored,
        volumesRestored,
        configRestored,
        certificatesRestored,
        safetyDatabaseBackupPath,
      };
    } finally {
      safeRemoveDir(stageDir, paths.temp);
    }
  }

  public applyRetention(policy: RetentionPolicyOptions): RetentionPruneResult {
    const paths = getPlatformPaths(this.homeDir);
    const removed: RetentionPruneResult['removed'] = [];
    const skipped: RetentionPruneResult['skipped'] = [];
    const cutoffMs =
      policy.maxAgeDays && policy.maxAgeDays > 0
        ? this.now().getTime() - policy.maxAgeDays * 86_400_000
        : null;

    const specs: Array<{ kind: BackupKind; keep: number }> = [
      { kind: 'database', keep: Math.max(1, Math.floor(policy.keepDatabase)) },
      { kind: 'volume', keep: Math.max(1, Math.floor(policy.keepVolume)) },
      { kind: 'full', keep: Math.max(1, Math.floor(policy.keepFull)) },
    ];

    for (const spec of specs) {
      const all = this.dbContext.repos.backups.listByKind(spec.kind);
      // Group volume backups by targetId so each volume keeps its own history.
      const groups = new Map<string, BackupRecord[]>();
      for (const bkp of all) {
        const key = spec.kind === 'volume' ? (bkp.targetId ?? '__global__') : '__all__';
        const list = groups.get(key) ?? [];
        list.push(bkp);
        groups.set(key, list);
      }

      for (const records of groups.values()) {
        // Protect the newest verified/restored backup in each group unconditionally.
        const verified = records.filter(
          (r) => r.status === 'verified' || r.status === 'restored',
        );
        const protectedId = verified[0]?.id ?? null;

        let keptVerified = 0;
        for (const rec of records) {
          if (rec.status === 'creating') {
            skipped.push({ id: rec.id, kind: spec.kind, reason: 'in_progress' });
            continue;
          }
          if (rec.id === protectedId) {
            keptVerified += 1;
            skipped.push({ id: rec.id, kind: spec.kind, reason: 'last_verified_protected' });
            continue;
          }

          const createdMs = Date.parse(rec.createdAt);
          const isExpired =
            cutoffMs !== null && Number.isFinite(createdMs) && createdMs < cutoffMs;
          const isVerified = rec.status === 'verified' || rec.status === 'restored';

          let removeReason: string | null = null;
          if (!isVerified && isExpired) {
            removeReason = 'failed_expired';
          } else if (isVerified) {
            if (keptVerified >= spec.keep) {
              removeReason = 'exceeds_keep_count';
            } else if (isExpired) {
              removeReason = 'exceeds_max_age';
            } else {
              keptVerified += 1;
            }
          }

          if (!removeReason) continue;

          try {
            if (fs.existsSync(rec.filePath)) {
              safeUnlinkFile(rec.filePath, paths.root);
            }
            this.dbContext.repos.backups.delete(rec.id);
            removed.push({
              id: rec.id,
              kind: spec.kind,
              filePath: rec.filePath,
              reason: removeReason,
            });
          } catch (err) {
            skipped.push({
              id: rec.id,
              kind: spec.kind,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }

    return { removed, skipped };
  }

  public deleteBackup(backupId: string, options: { force?: boolean } = {}): void {
    const record = this.dbContext.repos.backups.findById(backupId);
    if (!record) throw new NotFoundError('Backup', backupId);

    if (
      !options.force &&
      record.kind === 'database' &&
      (record.status === 'verified' || record.status === 'restored')
    ) {
      const count = this.dbContext.repos.backups.countVerifiedByKind('database');
      if (count <= 1) {
        throw new ConflictError(
          'Refusing to delete the last verified database backup. Pass force=true to override.',
        );
      }
    }

    const paths = getPlatformPaths(this.homeDir);
    if (fs.existsSync(record.filePath)) {
      safeUnlinkFile(record.filePath, paths.root);
    }
    this.dbContext.repos.backups.delete(record.id);
  }

  public exportMetadataJson(): MetadataExportPayload {
    const projects = this.dbContext.repos.projects.list({ page: 1, limit: 1000 }).items;
    const apps = this.dbContext.repos.applications.list({ page: 1, limit: 1000 }).items;
    const domains = this.dbContext.repos.domains.listAll();
    const backups = this.dbContext.repos.backups.list({ page: 1, limit: 1000 }).items;
    const jobs = this.dbContext.repos.jobs.list();

    const volumes = apps.flatMap((app) =>
      this.dbContext.repos.volumes.listByApplication(app.id),
    );

    return {
      exportVersion: 1,
      exportedAt: this.now().toISOString(),
      platformVersion: this.platformVersion,
      redactionNotice:
        'Structural metadata export only. Secrets, environment values, credentials, password hashes, tokens, and encryption keys are excluded.',
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        createdAt: p.createdAt,
      })),
      applications: apps.map((a) => ({
        id: a.id,
        projectId: a.projectId,
        name: a.name,
        slug: a.slug,
        type: a.type,
        runtimeId: a.runtimeId,
        createdAt: a.createdAt,
      })),
      domains: domains.map((d) => ({
        id: d.id,
        applicationId: d.applicationId,
        hostname: d.hostname,
        isPrimary: d.isPrimary,
        dnsStatus: d.dnsStatus,
        routingStatus: d.routingStatus,
      })),
      volumes: volumes.map((v) => ({
        id: v.id,
        applicationId: v.applicationId,
        name: v.name,
        relativePath: v.relativePath,
        sizeBytes: v.sizeBytes,
      })),
      jobs: jobs.map((j) => ({
        id: j.id,
        applicationId: j.applicationId,
        name: j.name,
        cronExpression: j.cronExpression,
        timezone: j.timezone,
        enabled: j.enabled,
      })),
      backups: backups.map((b) => ({
        id: b.id,
        kind: b.kind,
        targetId: b.targetId,
        sizeBytes: b.sizeBytes,
        sha256: b.sha256,
        status: b.status,
        createdAt: b.createdAt,
        verifiedAt: b.verifiedAt,
      })),
    };
  }

  public cleanupStaleTempFiles(maxAgeMs = 3_600_000): string[] {
    const paths = getPlatformPaths(this.homeDir);
    const cutoff = this.now().getTime() - maxAgeMs;
    const cleaned: string[] = [];

    const scanDir = (dir: string, allowedRoot: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        if (
          !name.startsWith('.backup-staging-') &&
          !name.startsWith('.verify-') &&
          !name.startsWith('.full-restore-') &&
          !name.includes('.tmp-') &&
          !name.includes('.restore-')
        ) {
          continue;
        }
        const full = assertPathWithinBase(allowedRoot, path.join(dir, name));
        const lstat = fs.lstatSync(full);
        if (lstat.isSymbolicLink() || lstat.mtimeMs > cutoff) continue;
        fs.rmSync(full, { recursive: true, force: true });
        cleaned.push(full);
      }
    };

    scanDir(paths.temp, paths.temp);
    for (const kind of ['database', 'volume', 'full'] as const) {
      scanDir(path.join(paths.backups, kind), paths.backups);
    }
    return cleaned;
  }
}
