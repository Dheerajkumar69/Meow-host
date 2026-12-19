import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { extractArchiveSafely } from '@meowdeploy/git-provider';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ArchiveSecurityError,
  ensureAppDirectories,
  ensurePlatformDirectories,
  getPlatformPaths,
  PathSecurityError,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import {
  BackupService,
  compareSemver,
  createSafeTarGzArchive,
  UpdateManager,
  verifyTarGzArchive,
} from '../index.js';

describe('@meowdeploy/backup — tar.gz, backups, restore, retention, export & updater', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempHome(prefix = 'md-bkp-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    ensurePlatformDirectories(dir);
    return dir;
  }

  it('creates and verifies deterministic tar.gz archives with PAX long paths and rejects escaping symlinks', async () => {
    const home = makeTempHome();
    const src = path.join(home, 'temp', 'src');
    const outDir = path.join(home, 'backups');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'hello.txt'), 'meow-data', { mode: 0o644 });
    const longSubdir = path.join(src, 'a'.repeat(55), 'b'.repeat(55));
    fs.mkdirSync(longSubdir, { recursive: true });
    fs.writeFileSync(path.join(longSubdir, 'deep-file-name.txt'), 'deep-content');
    fs.mkdirSync(path.join(src, 'empty-dir'), { recursive: true });

    const archivePath = path.join(outDir, 'sample.tar.gz');
    const created = await createSafeTarGzArchive(src, archivePath, home);
    assert.equal(fs.statSync(archivePath).mode & 0o777, 0o600);
    assert.equal(created.files.length, 2);

    const verified = await verifyTarGzArchive(archivePath, home, {
      expectedSha256: created.sha256,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.errors.length, 0);

    // Extract back and confirm content matches.
    const extractDir = path.join(home, 'temp', 'extracted');
    await extractArchiveSafely(archivePath, extractDir, home, { format: 'tar.gz' });
    assert.equal(fs.readFileSync(path.join(extractDir, 'hello.txt'), 'utf8'), 'meow-data');
    assert.equal(
      fs.readFileSync(path.join(extractDir, 'a'.repeat(55), 'b'.repeat(55), 'deep-file-name.txt'), 'utf8'),
      'deep-content',
    );

    // Tampered SHA-256 fails verification.
    const badHash = await verifyTarGzArchive(archivePath, home, {
      expectedSha256: '0'.repeat(64),
    });
    assert.equal(badHash.ok, false);

    // Escaping symlink MUST be rejected during archive creation.
    const evilSrc = path.join(home, 'temp', 'evil-src');
    fs.mkdirSync(evilSrc, { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(evilSrc, 'escape'));
    await assert.rejects(
      () =>
        createSafeTarGzArchive(evilSrc, path.join(outDir, 'evil.tar.gz'), home, {
          symlinkPolicy: 'contained_only',
        }),
      ArchiveSecurityError,
    );
  });

  it('creates, verifies, detects tampering, restores database & volume backups, and excludes keyring from full backups', async () => {
    const home = makeTempHome();
    const paths = getPlatformPaths(home);
    const sentinelSecret = 'SUPER_SECRET_ENV_VALUE_987654321';
    const keyBytes = Buffer.alloc(32, 0x42);
    const keyringPath = path.join(paths.encryption, 'keyring.json');
    fs.writeFileSync(
      keyringPath,
      JSON.stringify({ version: 1, activeKeyId: 'k1', keys: { k1: { keyBase64: keyBytes.toString('base64') } } }),
      { mode: 0o600 },
    );

    const keyManager = new StaticKeyManager(keyBytes);
    const dbCtx = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    cleanups.push(() => dbCtx.close());

    const project = dbCtx.repos.projects.create({ slug: 'demo', name: 'Demo', defaultEnvironment: 'production' });
    const app = dbCtx.repos.applications.create({
      projectId: project.id,
      slug: 'web',
      name: 'Web',
      type: 'static',
    });
    dbCtx.repos.environments.setVariable({
      applicationId: app.id,
      environment: 'production',
      key: 'API_SECRET',
      value: sentinelSecret,
      scope: 'runtime',
      isSecret: true,
    });

    const appPaths = ensureAppDirectories(home, app.id);
    fs.writeFileSync(path.join(appPaths.shared, 'upload.txt'), 'original-upload');
    fs.writeFileSync(path.join(paths.config, 'meowdeploy.env'), 'MEOWDEPLOY_PORT=4100\n', { mode: 0o600 });
    fs.writeFileSync(path.join(paths.certificates, 'dummy.pem'), 'CERT-DATA', { mode: 0o600 });

    const events: string[] = [];
    const eventBus = new TypedEventBus<PlatformEventMap>();
    eventBus.on('backup.status_changed', (ev) => {
      events.push(`${ev.kind}:${ev.status}`);
    });

    const svc = new BackupService({ homeDir: home, dbContext: dbCtx, eventBus });

    // 1. Database backup create + verify.
    const dbBkp = await svc.createDatabaseBackup({ notes: 'initial' });
    assert.equal(dbBkp.status, 'verified');
    assert.equal((await svc.verifyBackup(dbBkp.id)).ok, true);

    // 2. Volume backup create, mutate live data, restore, confirm original data restored + safety backup created.
    const volBkp = await svc.createVolumeBackup({ applicationId: app.id, notes: 'vol-1' });
    assert.equal(volBkp.status, 'verified');
    fs.writeFileSync(path.join(appPaths.shared, 'upload.txt'), 'corrupted-upload');
    const volRestore = await svc.restoreVolumeBackup({ backupId: volBkp.id, createSafetyBackup: true });
    assert.ok(volRestore.safetyBackupId);
    assert.equal(fs.readFileSync(path.join(appPaths.shared, 'upload.txt'), 'utf8'), 'original-upload');

    // 3. Full backup bundle create + verify + keyring exclusion check.
    const { backup: fullBkp, manifest } = await svc.createFullBackup({ notes: 'full-1' });
    assert.equal(manifest.includesEncryptionKey, false);
    assert.equal(
      manifest.files.some((f) => f.path.includes('keyring') || f.path.includes('encryption/')),
      false,
    );
    const fullVerify = await svc.verifyBackup(fullBkp.id);
    assert.equal(fullVerify.ok, true);

    // 4. Full offline restore into a brand new home directory.
    const restoreTarget = makeTempHome('md-restored-');
    const offline = await svc.restoreFullBackupOffline({
      backupId: fullBkp.id,
      targetHomeDir: restoreTarget,
    });
    assert.equal(offline.databaseRestored, true);
    assert.equal(offline.volumesRestored, 1);
    assert.equal(offline.configRestored, true);
    assert.equal(offline.certificatesRestored, true);
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, 'apps', app.id, 'shared', 'upload.txt'), 'utf8'),
      'original-upload',
    );
    assert.equal(
      fs.existsSync(path.join(restoreTarget, 'data', 'encryption', 'keyring.json')),
      false,
    );

    // 5. Redacted metadata export MUST NOT contain sentinel secret values or key bytes.
    const exported = JSON.stringify(svc.exportMetadataJson());
    assert.equal(exported.includes(sentinelSecret), false);
    assert.equal(exported.includes(keyBytes.toString('base64')), false);
    assert.equal(exported.includes('web'), true);

    // 6. Tamper detection marks backup failed.
    const raw = fs.readFileSync(dbBkp.filePath);
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
    fs.writeFileSync(dbBkp.filePath, raw);
    const tamperRes = await svc.verifyBackup(dbBkp.id);
    assert.equal(tamperRes.ok, false);
    assert.equal(tamperRes.backup.status, 'failed');

    // 7. Events fired.
    assert.ok(events.includes('database:verified'));
    assert.ok(events.includes('volume:restored'));
    assert.ok(events.includes('full:verified'));
  });

  it('enforces retention pruning while protecting the last verified backup per kind', async () => {
    const home = makeTempHome();
    const paths = getPlatformPaths(home);
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 7));
    const dbCtx = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    cleanups.push(() => dbCtx.close());

    let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
    const svc = new BackupService({
      homeDir: home,
      dbContext: dbCtx,
      now: () => new Date(clockMs),
    });

    const b1 = await svc.createDatabaseBackup({ notes: 'b1' });
    clockMs += 1000;
    const b2 = await svc.createDatabaseBackup({ notes: 'b2' });
    clockMs += 1000;
    const b3 = await svc.createDatabaseBackup({ notes: 'b3' });

    const pruned = svc.applyRetention({ keepDatabase: 1, keepVolume: 1, keepFull: 1 });
    assert.equal(pruned.removed.length, 2);
    assert.equal(fs.existsSync(b1.filePath), false);
    assert.equal(fs.existsSync(b2.filePath), false);
    assert.equal(fs.existsSync(b3.filePath), true);

    // Deleting the last verified database backup refuses without force=true.
    assert.throws(() => svc.deleteBackup(b3.id));
    assert.equal(fs.existsSync(b3.filePath), true);

    // Prune again still protects b3.
    const prunedAgain = svc.applyRetention({ keepDatabase: 1, keepVolume: 1, keepFull: 1, maxAgeDays: 1 });
    assert.equal(prunedAgain.removed.length, 0);
    assert.equal(fs.existsSync(b3.filePath), true);

    // Symlink guard on deleteBackup.
    const symlinkTarget = path.join(home, 'outside-keep.txt');
    fs.writeFileSync(symlinkTarget, 'do-not-delete');
    const badPath = path.join(paths.backups, 'database', 'symlink.db');
    fs.symlinkSync(symlinkTarget, badPath);
    const badRec = dbCtx.repos.backups.create({
      kind: 'database',
      filePath: badPath,
      status: 'failed',
    });
    assert.throws(() => svc.deleteBackup(badRec.id, { force: true }), PathSecurityError);
    assert.equal(fs.existsSync(symlinkTarget), true);
  });

  it('UpdateManager verifies Ed25519 signatures, blocks SSRF manifests, swaps symlinks atomically, and rolls back', async () => {
    assert.ok(compareSemver('0.2.0', '0.1.9') > 0);
    assert.ok(compareSemver('1.0.0-alpha.1', '1.0.0') < 0);
    assert.equal(compareSemver('1.2.3', '1.2.3'), 0);

    const home = makeTempHome('md-upd-');
    const paths = getPlatformPaths(home);
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 9));
    const dbCtx = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    cleanups.push(() => dbCtx.close());
    const backupService = new BackupService({ homeDir: home, dbContext: dbCtx });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const makeReleaseArchive = async (version: string, includeEntrypoint = true) => {
      const stage = path.join(home, 'temp', `pkg-src-${version}`);
      fs.mkdirSync(path.join(stage, 'apps/server/dist'), { recursive: true });
      fs.writeFileSync(
        path.join(stage, 'package.json'),
        JSON.stringify({ name: 'meowdeploy', version, meowdeploy: { minNodeMajor: 22 } }),
      );
      if (includeEntrypoint) {
        fs.writeFileSync(path.join(stage, 'apps/server/dist/main.js'), `// release ${version}\n`);
      }
      const archive = path.join(home, 'artifacts', `release-${version}.tar.gz`);
      const res = await createSafeTarGzArchive(stage, archive, home);
      const sig = crypto.sign(null, fs.readFileSync(archive), privateKey).toString('base64');
      return { archive, sha256: res.sha256, sig };
    };

    const mgr = new UpdateManager({
      homeDir: home,
      currentVersion: '0.1.0',
      publicKeyPem: pubPem,
      requireSignature: true,
      backupService,
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.2.0',
            artifactUrl: 'https://releases.example.com/meow-0.2.0.tar.gz',
            sha256: 'a'.repeat(64),
          }),
          { status: 200 },
        ),
    });

    // Source checkout layout reported honestly before first release.
    assert.equal(mgr.getVersionInfo().installLayout, 'source_checkout');

    // SSRF blocked on loopback manifest check.
    await assert.rejects(() =>
      mgr.checkForUpdate({ manifestUrl: 'https://169.254.169.254/latest/meta-data/' }),
    );

    // Valid remote manifest check.
    const check = await mgr.checkForUpdate({ manifestUrl: 'https://releases.example.com/latest.json' });
    assert.equal(check.updateAvailable, true);
    assert.equal(check.latestVersion, '0.2.0');

    // Install release 0.1.0 & 0.2.0.
    const r1 = await makeReleaseArchive('0.1.0');
    const r2 = await makeReleaseArchive('0.2.0');
    const rBad = await makeReleaseArchive('0.3.0', false);

    // Reject unsigned update when requireSignature=true.
    await assert.rejects(() =>
      mgr.applyUpdate({
        artifactPath: r1.archive,
        version: '0.1.0',
        expectedSha256: r1.sha256,
      }),
    );

    // Reject bad signature.
    await assert.rejects(() =>
      mgr.applyUpdate({
        artifactPath: r1.archive,
        version: '0.1.0',
        expectedSha256: r1.sha256,
        signatureBase64: r2.sig,
      }),
    );

    // Apply signed 0.1.0.
    const applied1 = await mgr.applyUpdate({
      artifactPath: r1.archive,
      version: '0.1.0',
      expectedSha256: r1.sha256,
      signatureBase64: r1.sig,
    });
    assert.equal(applied1.signatureVerified, true);
    assert.ok(applied1.backupId);
    assert.equal(mgr.getVersionInfo().installLayout, 'versioned_release');

    // Apply signed 0.2.0.
    const applied2 = await mgr.applyUpdate({
      artifactPath: r2.archive,
      version: '0.2.0',
      expectedSha256: r2.sha256,
      signatureBase64: r2.sig,
    });
    assert.equal(applied2.previousVersion, '0.1.0');
    assert.equal(path.basename(fs.readlinkSync(path.join(home, 'current'))), '0.2.0');

    // Compatibility failure (missing entrypoint) MUST leave `current` at 0.2.0.
    await assert.rejects(() =>
      mgr.applyUpdate({
        artifactPath: rBad.archive,
        version: '0.3.0',
        expectedSha256: rBad.sha256,
        signatureBase64: rBad.sig,
      }),
    );
    assert.equal(path.basename(fs.readlinkSync(path.join(home, 'current'))), '0.2.0');

    // Rollback atomically switches `current` back to 0.1.0.
    const rolled = mgr.rollbackUpdate();
    assert.equal(rolled.fromVersion, '0.2.0');
    assert.equal(rolled.toVersion, '0.1.0');
    assert.equal(path.basename(fs.readlinkSync(path.join(home, 'current'))), '0.1.0');
  });
});
