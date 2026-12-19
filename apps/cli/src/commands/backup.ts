import fs from 'node:fs';
import path from 'node:path';
import { BackupService, verifyTarGzArchive } from '@meowdeploy/backup';
import {
  createDatabaseContext,
  createVerifiedDatabaseBackup,
  openDatabase,
  restoreDatabaseFromBackup,
  verifyBackupFile,
  type BackupKind,
  type DatabaseContext,
} from '@meowdeploy/database';
import { loadKeyManagerFromConfig } from '@meowdeploy/security';
import { getPlatformPaths } from '@meowdeploy/shared';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';

async function withLocalBackupService<T>(
  ctx: CliContext,
  fn: (svc: BackupService, dbCtx: DatabaseContext) => Promise<T>,
): Promise<T> {
  const paths = getPlatformPaths(ctx.homeDir);
  if (!fs.existsSync(paths.databaseFile)) {
    throw new CliError(`Database file not found at '${paths.databaseFile}'.`, {
      exitCode: CliExitCode.ERROR,
      code: 'DB_NOT_FOUND',
    });
  }
  const keyringPath = path.join(paths.encryption, 'keyring.json');
  const keyManager = loadKeyManagerFromConfig({ keyringPath, allowCreate: false });
  const dbCtx = await createDatabaseContext({
    dbPath: paths.databaseFile,
    keyManager,
    backupDir: paths.databaseBackups,
    backupBaseDir: paths.root,
  });
  try {
    const svc = new BackupService({
      homeDir: ctx.homeDir,
      dbContext: dbCtx,
      now: ctx.now,
    });
    return await fn(svc, dbCtx);
  } finally {
    dbCtx.close();
  }
}

export async function handleBackup(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const paths = getPlatformPaths(ctx.homeDir);

  if (sub === 'create') {
    const parsed = parseCommandArgs(rest, {
      strings: ['kind', 'app', 'volume', 'notes', 'out'],
    });
    const kind = (parsed.flags.kind ?? 'database') as string;
    if (kind !== 'database' && kind !== 'volume' && kind !== 'full') {
      throw new CliError(`Invalid --kind '${kind}'. Use: database, volume, full.`, {
        exitCode: CliExitCode.USAGE,
      });
    }

    if (kind === 'database' && typeof parsed.flags.out === 'string') {
      if (!fs.existsSync(paths.databaseFile)) {
        throw new CliError(`Database file not found at '${paths.databaseFile}'.`, {
          exitCode: CliExitCode.ERROR,
          code: 'DB_NOT_FOUND',
        });
      }
      const destPath = path.resolve(parsed.flags.out);
      const db = openDatabase(paths.databaseFile, { readOnly: true, walMode: false });
      try {
        const result = await createVerifiedDatabaseBackup(db, destPath, path.dirname(destPath));
        printResult(
          ctx,
          { ...result, kind: 'database' },
          (val) =>
            `Created verified SQLite backup: ${val.path} (${val.sizeBytes} bytes, sha256=${val.sha256.slice(0, 16)}...).`,
        );
      } finally {
        db.close();
      }
      return;
    }

    const keyringExists = fs.existsSync(path.join(paths.encryption, 'keyring.json'));
    if (kind === 'database' && !keyringExists) {
      // Fallback for DB-only fixtures initialized without a keyring file.
      if (!fs.existsSync(paths.databaseFile)) {
        throw new CliError(`Database file not found at '${paths.databaseFile}'.`, {
          exitCode: CliExitCode.ERROR,
          code: 'DB_NOT_FOUND',
        });
      }
      const stamp = ctx.now().toISOString().replace(/[:.]/g, '-');
      const destPath = path.join(paths.databaseBackups, `platform-${stamp}.db`);
      const db = openDatabase(paths.databaseFile, { readOnly: true, walMode: false });
      try {
        const result = await createVerifiedDatabaseBackup(db, destPath, paths.databaseBackups);
        printResult(
          ctx,
          { ...result, kind: 'database' },
          (val) =>
            `Created verified SQLite backup: ${val.path} (${val.sizeBytes} bytes, sha256=${val.sha256.slice(0, 16)}...).`,
        );
      } finally {
        db.close();
      }
      return;
    }

    await withLocalBackupService(ctx, async (svc) => {
      if (kind === 'database') {
        const bkp = await svc.createDatabaseBackup({
          notes: typeof parsed.flags.notes === 'string' ? parsed.flags.notes : null,
        });
        printResult(
          ctx,
          { backup: bkp },
          (val) =>
            `Created verified database backup ${val.backup.id}: ${val.backup.filePath} (${val.backup.sizeBytes} bytes, sha256=${(val.backup.sha256 ?? '').slice(0, 16)}...).`,
        );
      } else if (kind === 'volume') {
        const appId = typeof parsed.flags.app === 'string' ? parsed.flags.app : '';
        if (!appId) {
          throw new CliError('--app <applicationId> is required for --kind volume.', {
            exitCode: CliExitCode.USAGE,
          });
        }
        const bkp = await svc.createVolumeBackup({
          applicationId: appId,
          ...(typeof parsed.flags.volume === 'string' ? { volumeId: parsed.flags.volume } : {}),
          notes: typeof parsed.flags.notes === 'string' ? parsed.flags.notes : null,
        });
        printResult(
          ctx,
          { backup: bkp },
          (val) =>
            `Created verified volume backup ${val.backup.id}: ${val.backup.filePath} (${val.backup.sizeBytes} bytes, sha256=${(val.backup.sha256 ?? '').slice(0, 16)}...).`,
        );
      } else {
        const { backup, manifest } = await svc.createFullBackup({
          notes: typeof parsed.flags.notes === 'string' ? parsed.flags.notes : null,
          ...(typeof parsed.flags.out === 'string'
            ? { destinationPath: path.resolve(parsed.flags.out) }
            : {}),
        });
        printResult(
          ctx,
          { backup, manifest },
          (val) =>
            `Created verified full backup ${val.backup.id}: ${val.backup.filePath} (${val.backup.sizeBytes} bytes, sha256=${(val.backup.sha256 ?? '').slice(0, 16)}...).\n` +
            `WARNING: ${val.manifest.warning}`,
        );
      }
    });
    return;
  }

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['kind'] });
    const rawKind = typeof parsed.flags.kind === 'string' ? parsed.flags.kind : undefined;
    let kindFilter: BackupKind | undefined;
    if (rawKind !== undefined) {
      if (rawKind !== 'database' && rawKind !== 'volume' && rawKind !== 'full') {
        throw new CliError(`Invalid --kind '${rawKind}'.`, { exitCode: CliExitCode.USAGE });
      }
      kindFilter = rawKind;
    }

    const keyringPath = path.join(paths.encryption, 'keyring.json');
    if (fs.existsSync(paths.databaseFile) && fs.existsSync(keyringPath)) {
      await withLocalBackupService(ctx, async (_svc, dbCtx) => {
        const res = dbCtx.repos.backups.list({
          ...(kindFilter ? { kind: kindFilter } : {}),
          page: 1,
          limit: 100,
        });
        printResult(ctx, { items: res.items, total: res.total }, (val) =>
          formatTable(
            ['ID', 'KIND', 'STATUS', 'SIZE (BYTES)', 'CREATED', 'PATH'],
            val.items.map((b) => [
              b.id,
              b.kind,
              b.status,
              String(b.sizeBytes),
              b.createdAt,
              path.basename(b.filePath),
            ]),
          ),
        );
      });
      return;
    }

    const items: Array<{ file: string; path: string; sizeBytes: number; modifiedAt: string }> = [];
    if (fs.existsSync(paths.databaseBackups)) {
      for (const name of fs.readdirSync(paths.databaseBackups).sort()) {
        if (!name.endsWith('.db') && !name.endsWith('.sqlite')) continue;
        const full = path.join(paths.databaseBackups, name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        items.push({
          file: name,
          path: full,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      }
    }
    printResult(ctx, { items, backupDir: paths.databaseBackups }, (val) =>
      formatTable(
        ['FILE', 'SIZE (BYTES)', 'MODIFIED'],
        val.items.map((b) => [b.file, String(b.sizeBytes), b.modifiedAt]),
      ),
    );
    return;
  }

  if (sub === 'verify') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) {
      throw new CliError('Usage: meowdeploy backup verify <backup-id-or-file-path>', {
        exitCode: CliExitCode.USAGE,
      });
    }
    if (ref.startsWith('bkp_')) {
      await withLocalBackupService(ctx, async (svc) => {
        const outcome = await svc.verifyBackup(ref);
        printResult(ctx, outcome, (val) =>
          val.ok
            ? `Backup '${val.backup.id}' PASSED verification (${val.sizeBytes} bytes, sha256=${val.sha256.slice(0, 16)}...).`
            : `Backup '${val.backup.id}' FAILED verification: ${val.errors.join('; ')}`,
        );
        if (!outcome.ok) {
          throw new CliError('Backup verification failed.', {
            exitCode: CliExitCode.ERROR,
            code: 'BACKUP_INVALID',
          });
        }
      });
      return;
    }

    const target = path.resolve(ref);
    if (target.endsWith('.tar.gz') || target.endsWith('.tgz')) {
      const res = await verifyTarGzArchive(target, path.dirname(target));
      printResult(ctx, res, (val) =>
        val.ok
          ? `Archive '${val.path}' passed tar.gz integrity checks (${val.entryCount} entries, ${val.sizeBytes} bytes, sha256=${val.sha256.slice(0, 16)}...).`
          : `Archive '${val.path}' FAILED verification: ${val.errors.join('; ')}`,
      );
      if (!res.ok) {
        throw new CliError('Backup archive verification failed.', {
          exitCode: CliExitCode.ERROR,
          code: 'BACKUP_INVALID',
        });
      }
      return;
    }

    const res = verifyBackupFile(target);
    printResult(ctx, res, (val) =>
      val.ok
        ? `Backup '${val.path}' passed SQLite integrity and foreign-key checks (${val.sizeBytes} bytes, sha256=${val.sha256.slice(0, 16)}...).`
        : `Backup '${val.path}' FAILED verification: ${val.integrityErrors.join('; ')}`,
    );
    if (!res.ok) {
      throw new CliError('Backup integrity verification failed.', {
        exitCode: CliExitCode.ERROR,
        code: 'BACKUP_INVALID',
      });
    }
    return;
  }

  if (sub === 'restore') {
    const parsed = parseCommandArgs(rest, {
      booleans: ['yes'],
      strings: ['kind', 'target-home'],
    });
    const ref = parsed.positionals[0];
    if (!ref) {
      throw new CliError('Usage: meowdeploy backup restore <backup-id-or-file-path> --yes', {
        exitCode: CliExitCode.USAGE,
      });
    }
    if (!parsed.flags.yes) {
      throw new CliError(
        'Refusing to restore backup without --yes confirmation. Stop the MeowDeploy server before restoring database or full backups.',
        { exitCode: CliExitCode.USAGE, code: 'CONFIRMATION_REQUIRED' },
      );
    }

    if (ref.startsWith('bkp_')) {
      await withLocalBackupService(ctx, async (svc, dbCtx) => {
        const rec = dbCtx.repos.backups.findById(ref);
        if (!rec) {
          throw new CliError(`Backup '${ref}' not found.`, {
            exitCode: CliExitCode.ERROR,
            code: 'NOT_FOUND',
          });
        }
        if (rec.kind === 'database') {
          const outcome = await svc.verifyBackup(rec.id);
          if (!outcome.ok) {
            throw new CliError(`Backup failed verification: ${outcome.errors.join('; ')}`, {
              exitCode: CliExitCode.ERROR,
              code: 'BACKUP_INVALID',
            });
          }
          const restored = restoreDatabaseFromBackup({
            backupPath: rec.filePath,
            targetPath: paths.databaseFile,
            allowedBaseDir: paths.root,
            safetyBackupDir: paths.databaseBackups,
          });
          dbCtx.repos.backups.markRestored(rec.id);
          printResult(ctx, { ok: true, kind: 'database', ...restored }, (val) =>
            `Restored database '${val.restoredPath}' from '${rec.id}'. Safety backup: ${val.safetyBackupPath ?? 'none'}.`,
          );
        } else if (rec.kind === 'volume') {
          const restored = await svc.restoreVolumeBackup({ backupId: rec.id });
          printResult(ctx, { ok: true, kind: 'volume', ...restored }, (val) =>
            `Restored volume backup '${rec.id}' to '${val.restoredPath}'. Safety backup: ${val.safetyBackupId ?? 'none'}.`,
          );
        } else {
          const restored = await svc.restoreFullBackupOffline({
            backupId: rec.id,
            ...(typeof parsed.flags['target-home'] === 'string'
              ? { targetHomeDir: path.resolve(parsed.flags['target-home']) }
              : {}),
          });
          printResult(ctx, { ok: true, kind: 'full', ...restored }, (val) =>
            `Restored full backup '${rec.id}' into '${val.restoredHomeDir}' (db=${val.databaseRestored}, volumes=${val.volumesRestored}, config=${val.configRestored}, certs=${val.certificatesRestored}).`,
          );
        }
      });
      return;
    }

    const backupPath = path.resolve(ref);
    if (backupPath.endsWith('.tar.gz') || backupPath.endsWith('.tgz')) {
      await withLocalBackupService(ctx, async (svc) => {
        const restored = await svc.restoreFullBackupOffline({
          archivePath: backupPath,
          ...(typeof parsed.flags['target-home'] === 'string'
            ? { targetHomeDir: path.resolve(parsed.flags['target-home']) }
            : {}),
        });
        printResult(ctx, { ok: true, kind: 'full', ...restored }, (val) =>
          `Restored full backup archive '${backupPath}' into '${val.restoredHomeDir}'.`,
        );
      });
      return;
    }

    const restored = restoreDatabaseFromBackup({
      backupPath,
      targetPath: paths.databaseFile,
      allowedBaseDir: paths.root,
      safetyBackupDir: paths.databaseBackups,
    });
    printResult(ctx, { ok: true, ...restored }, (val) =>
      `Restored database '${val.restoredPath}' from '${backupPath}'. Safety backup: ${val.safetyBackupPath ?? 'none'}.`,
    );
    return;
  }

  if (sub === 'prune') {
    const parsed = parseCommandArgs(rest, {
      booleans: ['yes'],
      strings: ['keep-db', 'keep-volume', 'keep-full', 'max-age-days'],
    });
    if (!parsed.flags.yes) {
      throw new CliError('Refusing to prune backups without --yes confirmation.', {
        exitCode: CliExitCode.USAGE,
        code: 'CONFIRMATION_REQUIRED',
      });
    }
    const keepDatabase = parsed.flags['keep-db'] ? Number(parsed.flags['keep-db']) : 7;
    const keepVolume = parsed.flags['keep-volume'] ? Number(parsed.flags['keep-volume']) : 5;
    const keepFull = parsed.flags['keep-full'] ? Number(parsed.flags['keep-full']) : 3;
    const maxAgeDays = parsed.flags['max-age-days']
      ? Number(parsed.flags['max-age-days'])
      : undefined;

    await withLocalBackupService(ctx, async (svc) => {
      const result = svc.applyRetention({
        keepDatabase,
        keepVolume,
        keepFull,
        ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
      });
      printResult(ctx, result, (val) =>
        `Pruned ${val.removed.length} backup(s); skipped ${val.skipped.length}.`,
      );
    });
    return;
  }

  if (sub === 'export') {
    const parsed = parseCommandArgs(rest, { strings: ['out'] });
    await withLocalBackupService(ctx, async (svc) => {
      const payload = svc.exportMetadataJson();
      if (typeof parsed.flags.out === 'string') {
        const outPath = path.resolve(parsed.flags.out);
        fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
        printResult(ctx, { exported: true, path: outPath }, (val) =>
          `Exported redacted metadata JSON to '${val.path}'.`,
        );
      } else {
        printResult(ctx, payload, (val) => JSON.stringify(val, null, 2));
      }
    });
    return;
  }

  throw new CliError(
    `Unknown backup subcommand '${sub}'. Use: create, list, verify, restore, prune, export.`,
    { exitCode: CliExitCode.USAGE },
  );
}
