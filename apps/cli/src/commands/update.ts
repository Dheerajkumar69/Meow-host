import fs from 'node:fs';
import path from 'node:path';
import { BackupService, UpdateManager } from '@meowdeploy/backup';
import { createDatabaseContext } from '@meowdeploy/database';
import { loadKeyManagerFromConfig } from '@meowdeploy/security';
import { getPlatformPaths } from '@meowdeploy/shared';
import { printResult } from '../output.js';
import {
  CLI_VERSION,
  CliError,
  CliExitCode,
  parseCommandArgs,
  type CliContext,
} from '../types.js';

function createLocalUpdateManager(ctx: CliContext, backupService?: BackupService): UpdateManager {
  const manifestUrl = process.env.MEOWDEPLOY_UPDATE_MANIFEST_URL?.trim() || null;
  return new UpdateManager({
    homeDir: ctx.homeDir,
    currentVersion: CLI_VERSION,
    manifestUrl,
    ...(backupService ? { backupService } : {}),
    now: ctx.now,
  });
}

export async function handleUpdate(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'status';
  const rest = args.slice(1);

  if (sub === 'status') {
    parseCommandArgs(rest);
    const mgr = createLocalUpdateManager(ctx);
    const info = mgr.getVersionInfo();
    printResult(ctx, info, (val) =>
      [
        `Current version : ${val.currentVersion}`,
        `Install layout  : ${val.installLayout}`,
        `Releases dir    : ${val.releasesDir}`,
        `Current target  : ${val.currentReleaseTarget ?? 'none'}`,
        `Installed       : ${val.installedReleases.join(', ') || 'none'}`,
        `Previous release: ${val.previousRelease ?? 'none'}`,
        `Can rollback    : ${val.canRollback ? 'yes' : 'no'}`,
      ].join('\n'),
    );
    return;
  }

  if (sub === 'check') {
    const parsed = parseCommandArgs(rest, { strings: ['manifest-url'] });
    const mgr = createLocalUpdateManager(ctx);
    const res = await mgr.checkForUpdate(
      typeof parsed.flags['manifest-url'] === 'string'
        ? { manifestUrl: parsed.flags['manifest-url'] }
        : {},
    );
    printResult(ctx, res, (val) => {
      if (!val.configured) return `Update check unavailable: ${val.reason ?? 'no manifest URL configured.'}`;
      if (!val.updateAvailable) return `MeowDeploy ${val.currentVersion} is up to date (latest: ${val.latestVersion}).`;
      return `Update available: ${val.currentVersion} -> ${val.latestVersion} (sha256=${val.manifest?.sha256.slice(0, 16)}...)`;
    });
    return;
  }

  if (sub === 'apply') {
    const parsed = parseCommandArgs(rest, {
      strings: ['artifact', 'version', 'sha256', 'signature', 'pubkey'],
      booleans: ['allow-unsigned', 'skip-backup'],
    });
    const artifact = typeof parsed.flags.artifact === 'string' ? parsed.flags.artifact : '';
    const version = typeof parsed.flags.version === 'string' ? parsed.flags.version : '';
    const sha256 = typeof parsed.flags.sha256 === 'string' ? parsed.flags.sha256 : '';
    if (!artifact || !version || !sha256) {
      throw new CliError(
        'Usage: meowdeploy update apply --artifact <path> --version <semver> --sha256 <hex> [--signature <b64> --pubkey <path>] [--allow-unsigned]',
        { exitCode: CliExitCode.USAGE },
      );
    }

    const publicKeyPem =
      typeof parsed.flags.pubkey === 'string'
        ? fs.readFileSync(path.resolve(parsed.flags.pubkey), 'utf8')
        : undefined;
    const paths = getPlatformPaths(ctx.homeDir);
    const keyringPath = path.join(paths.encryption, 'keyring.json');

    let backupService: BackupService | undefined;
    let dbCtx: Awaited<ReturnType<typeof createDatabaseContext>> | undefined;
    if (!parsed.flags['skip-backup'] && fs.existsSync(paths.databaseFile) && fs.existsSync(keyringPath)) {
      const keyManager = loadKeyManagerFromConfig({ keyringPath, allowCreate: false });
      dbCtx = await createDatabaseContext({
        dbPath: paths.databaseFile,
        keyManager,
        backupDir: paths.databaseBackups,
        backupBaseDir: paths.root,
      });
      backupService = new BackupService({
        homeDir: ctx.homeDir,
        dbContext: dbCtx,
        now: ctx.now,
      });
    }

    try {
      const mgr = createLocalUpdateManager(ctx, backupService);
      const res = await mgr.applyUpdate({
        artifactPath: path.resolve(artifact),
        version,
        expectedSha256: sha256,
        ...(typeof parsed.flags.signature === 'string'
          ? { signatureBase64: parsed.flags.signature }
          : {}),
        ...(publicKeyPem ? { publicKeyPem } : {}),
        requireSignature: !parsed.flags['allow-unsigned'],
        createPreUpdateBackup: !parsed.flags['skip-backup'],
      });
      printResult(ctx, res, (val) =>
        `Updated release symlink ${val.previousVersion ?? 'none'} -> ${val.newVersion} (backup=${val.backupId ?? 'skipped'}, sigVerified=${val.signatureVerified}). Restart the server to activate.`,
      );
    } finally {
      dbCtx?.close();
    }
    return;
  }

  if (sub === 'rollback') {
    const parsed = parseCommandArgs(rest, { booleans: ['yes'] });
    if (!parsed.flags.yes) {
      throw new CliError('Refusing to roll back release without --yes confirmation.', {
        exitCode: CliExitCode.USAGE,
        code: 'CONFIRMATION_REQUIRED',
      });
    }
    const mgr = createLocalUpdateManager(ctx);
    const res = mgr.rollbackUpdate();
    printResult(ctx, res, (val) =>
      `Rolled back release symlink from ${val.fromVersion ?? 'unknown'} to ${val.toVersion}. Restart the server to activate.`,
    );
    return;
  }

  throw new CliError(`Unknown update subcommand '${sub}'. Use: status, check, apply, rollback.`, {
    exitCode: CliExitCode.USAGE,
  });
}
