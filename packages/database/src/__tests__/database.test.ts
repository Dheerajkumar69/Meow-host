import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  decryptSecret,
  FileKeyManager,
  generateOpaqueToken,
  hashToken,
  StaticKeyManager,
} from '@meowdeploy/security';
import {
  ConflictError,
  EncryptionKeyError,
  PathSecurityError,
  REDACTED,
  StateTransitionError,
} from '@meowdeploy/shared';
import {
  ALL_MIGRATIONS,
  checkDatabaseIntegrity,
  createDatabaseContext,
  createVerifiedDatabaseBackup,
  openDatabase,
  pruneBackups,
  restoreDatabaseFromBackup,
  rollbackToVersion,
  runMigrations,
  verifyBackupFile,
  withTransaction,
  type Migration,
} from '../index.js';

const REQUIRED_TABLES = [
  'users',
  'sessions',
  'projects',
  'applications',
  'repositories',
  'git_credentials',
  'environments',
  'environment_variables',
  'deployments',
  'deployment_events',
  'build_logs',
  'runtime_processes',
  'runtime_versions',
  'port_allocations',
  'domains',
  'certificates',
  'scheduled_jobs',
  'job_executions',
  'persistent_volumes',
  'backups',
  'audit_logs',
  'platform_settings',
  'webhook_events',
] as const;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@meowdeploy/database core, schema, migrations & backup', () => {
  it('enables WAL mode, 0600 permissions, foreign keys, and creates all 23 tables', async () => {
    const dir = makeTempDir('md-db-init-');
    const dbPath = path.join(dir, 'data', 'platform.db');
    const backupDir = path.join(dir, 'data', 'backups');
    const km = FileKeyManager.load({
      filePath: path.join(dir, 'data', 'encryption', 'keyring.json'),
      allowCreate: true,
    });

    const ctx = await createDatabaseContext({
      dbPath,
      keyManager: km,
      backupDir,
      backupBaseDir: dir,
    });

    try {
      assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
      const journalMode = ctx.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      assert.equal(journalMode.journal_mode.toLowerCase(), 'wal');

      const fk = ctx.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      assert.equal(fk.foreign_keys, 1);

      const tableRows = ctx.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tables = new Set(tableRows.map((r) => r.name));
      for (const required of REQUIRED_TABLES) {
        assert.equal(tables.has(required), true, `Missing required table '${required}'`);
      }

      assert.equal(checkDatabaseIntegrity(ctx.db).ok, true);
    } finally {
      ctx.close();
    }
  });

  it('supports nested savepoints and rejects async transaction callbacks', async () => {
    const db = openDatabase(':memory:');
    await runMigrations({ db, migrations: ALL_MIGRATIONS });

    assert.throws(
      () =>
        withTransaction(db, () => {
          return Promise.resolve('nope') as unknown as string;
        }),
      TypeError,
    );

    withTransaction(db, () => {
      db.prepare(
        "INSERT INTO platform_settings (key, value_json, is_encrypted, updated_at) VALUES ('outer', '1', 0, ?)",
      ).run(new Date().toISOString());

      assert.throws(() => {
        withTransaction(db, () => {
          db.prepare(
            "INSERT INTO platform_settings (key, value_json, is_encrypted, updated_at) VALUES ('inner', '2', 0, ?)",
          ).run(new Date().toISOString());
          throw new Error('rollback inner');
        });
      });
    });

    assert.ok(db.prepare("SELECT key FROM platform_settings WHERE key = 'outer'").get());
    assert.equal(db.prepare("SELECT key FROM platform_settings WHERE key = 'inner'").get(), undefined);
    db.close();
  });

  it('creates verified backup before migrating existing DB and detects checksum drift', async () => {
    const dir = makeTempDir('md-db-mig-');
    const dbPath = path.join(dir, 'platform.db');
    const backupDir = path.join(dir, 'backups');
    const db = openDatabase(dbPath);

    await runMigrations({ db, migrations: ALL_MIGRATIONS, dbPath, backupDir, backupBaseDir: dir });

    // Tampered migration checksum must fail loudly
    const tampered: Migration = {
      ...ALL_MIGRATIONS[0]!,
      upSql: `${ALL_MIGRATIONS[0]!.upSql}\n-- tampered`,
    };
    await assert.rejects(() => runMigrations({ db, migrations: [tampered] }), /checksum mismatch/i);

    // Adding v2 migration triggers backup-before-migrate
    const v2: Migration = {
      version: 2,
      name: '002_add_notes_table',
      upSql: 'CREATE TABLE demo_notes (id TEXT PRIMARY KEY, body TEXT);',
      downSql: 'DROP TABLE IF EXISTS demo_notes;',
    };
    const res = await runMigrations({
      db,
      migrations: [...ALL_MIGRATIONS, v2],
      dbPath,
      backupDir,
      backupBaseDir: dir,
    });
    assert.deepEqual(res.appliedVersions, [2]);
    assert.ok(res.backupPath && fs.existsSync(res.backupPath));
    assert.equal(verifyBackupFile(res.backupPath).ok, true);
    assert.equal(fs.statSync(res.backupPath).mode & 0o777, 0o600);

    // Roll back v2 cleanly
    const rb = await rollbackToVersion({
      db,
      migrations: [...ALL_MIGRATIONS, v2],
      targetVersion: 1,
      dbPath,
      backupDir,
      backupBaseDir: dir,
    });
    assert.deepEqual(rb.rolledBackVersions, [2]);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='demo_notes'").get(),
      undefined,
    );

    db.close();
  });

  it('creates online backup, rejects corrupted restore, restores cleanly, and prunes old backups', async () => {
    const dir = makeTempDir('md-db-bak-');
    const dbPath = path.join(dir, 'platform.db');
    const backupDir = path.join(dir, 'backups');
    const km = new StaticKeyManager();
    const ctx = await createDatabaseContext({ dbPath, keyManager: km, backupDir, backupBaseDir: dir });

    ctx.repos.settings.set('site_name', 'MeowDeploy', { encrypted: false });
    const backup1 = await createVerifiedDatabaseBackup(ctx.db, path.join(backupDir, 'b1.db'), dir);
    assert.equal(backup1.verified, true);
    assert.equal(fs.statSync(backup1.path).mode & 0o777, 0o600);

    // Path traversal blocked
    await assert.rejects(
      () => createVerifiedDatabaseBackup(ctx.db, path.join(dir, '..', 'evil.db'), dir),
      PathSecurityError,
    );

    // Mutate after backup
    ctx.repos.settings.set('site_name', 'Changed', { encrypted: false });
    ctx.close();

    // Corrupt backup must be refused on restore
    const badPath = path.join(backupDir, 'corrupt.db');
    fs.writeFileSync(badPath, 'not a sqlite db');
    assert.throws(
      () =>
        restoreDatabaseFromBackup({
          backupPath: badPath,
          targetPath: dbPath,
          allowedBaseDir: dir,
        }),
    );

    // Restore valid backup
    const restored = restoreDatabaseFromBackup({
      backupPath: backup1.path,
      targetPath: dbPath,
      allowedBaseDir: dir,
      safetyBackupDir: backupDir,
    });
    assert.ok(restored.safetyBackupPath && fs.existsSync(restored.safetyBackupPath));

    const reopened = await createDatabaseContext({ dbPath, keyManager: km });
    assert.equal(reopened.repos.settings.get('site_name'), 'MeowDeploy');
    reopened.close();

    // Prune keeps newest N
    fs.writeFileSync(path.join(backupDir, 'b2.db'), 'dummy1');
    fs.writeFileSync(path.join(backupDir, 'b3.db'), 'dummy2');
    const removed = pruneBackups(backupDir, 2);
    assert.ok(removed.length >= 1);
  });
});

describe('@meowdeploy/database repositories', () => {
  it('enforces security & data invariants across all core repositories', async () => {
    const km = new StaticKeyManager();
    const ctx = await createDatabaseContext({ dbPath: ':memory:', keyManager: km });

    try {
      // Users & Sessions (hashed tokens only)
      const owner = ctx.repos.users.create({
        email: 'Owner@Example.com',
        displayName: 'Owner',
        passwordHash: '$scrypt$test',
        role: 'owner',
      });
      assert.equal(owner.email, 'owner@example.com');
      assert.throws(
        () =>
          ctx.repos.users.create({
            email: 'owner@example.com',
            displayName: 'Dup',
            passwordHash: '$scrypt$test',
            role: 'admin',
          }),
        ConflictError,
      );

      const rawToken = generateOpaqueToken(32);
      const session = ctx.repos.sessions.create({
        userId: owner.id,
        tokenHash: hashToken(rawToken),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      assert.equal(ctx.repos.sessions.findActiveByTokenHash(hashToken(rawToken))?.id, session.id);
      ctx.repos.sessions.revokeById(session.id);
      assert.equal(ctx.repos.sessions.findActiveByTokenHash(hashToken(rawToken)), null);

      // Projects & Apps (auto-creates 3 environments)
      const project = ctx.repos.projects.create({
        slug: 'core-site',
        name: 'Core Site',
        createdBy: owner.id,
      });
      const app1 = ctx.repos.applications.create({
        projectId: project.id,
        slug: 'web',
        name: 'Web App',
        type: 'server',
      });
      const app2 = ctx.repos.applications.create({
        projectId: project.id,
        slug: 'api',
        name: 'API App',
        type: 'server',
      });
      assert.equal(ctx.repos.environments.listEnvironments(app1.id).length, 3);

      // Env vars: encrypted at rest, AAD-bound, build/runtime separated, rotation works
      ctx.repos.environments.setVariable({
        applicationId: app1.id,
        environment: 'production',
        scope: 'runtime',
        key: 'DB_SECRET',
        value: 'super-secret-dsn-value',
        isSecret: true,
        updatedBy: owner.id,
      });
      ctx.repos.environments.setVariable({
        applicationId: app1.id,
        environment: 'production',
        scope: 'build',
        key: 'VITE_API_URL',
        value: 'https://api.example.com',
        isSecret: false,
        updatedBy: owner.id,
      });

      const rawRow = ctx.db
        .prepare("SELECT value_enc FROM environment_variables WHERE key = 'DB_SECRET'")
        .get() as { value_enc: string };
      assert.equal(rawRow.value_enc.includes('super-secret-dsn-value'), false);

      // Cross-app AAD transplant must fail decryption
      assert.throws(
        () => decryptSecret(rawRow.value_enc, km, `env:${app2.id}:production:runtime:DB_SECRET`),
        EncryptionKeyError,
      );

      // Strict scope isolation: build scope does NOT contain runtime DB_SECRET
      const buildEnv = ctx.repos.environments.getDecryptedEnvMap(app1.id, 'production', 'build');
      assert.deepEqual(buildEnv, { VITE_API_URL: 'https://api.example.com' });
      const runtimeEnv = ctx.repos.environments.getDecryptedEnvMap(app1.id, 'production', 'runtime');
      assert.deepEqual(runtimeEnv, { DB_SECRET: 'super-secret-dsn-value' });

      // Metadata list never contains plaintext secret
      const meta = ctx.repos.environments.listVariableMetadata(app1.id);
      assert.equal(JSON.stringify(meta).includes('super-secret-dsn-value'), false);

      // Key rotation re-encrypts stored rows cleanly
      km.rotateKey();
      const rot = ctx.repos.environments.reencryptAllVariables();
      assert.equal(rot.rotated, 2);
      assert.equal(
        ctx.repos.environments.getDecryptedEnvMap(app1.id, 'production', 'runtime').DB_SECRET,
        'super-secret-dsn-value',
      );

      // Deployments: transactional state machine & event log
      const dep = ctx.repos.deployments.create({
        applicationId: app1.id,
        sourceType: 'git',
        branch: 'main',
        commitSha: 'abc1234',
        triggeredBy: owner.id,
      });
      ctx.repos.deployments.transitionState(dep.id, 'QUEUED');
      ctx.repos.deployments.transitionState(dep.id, 'FETCHING_SOURCE');
      ctx.repos.deployments.transitionState(dep.id, 'PREPARING_ENVIRONMENT');
      ctx.repos.deployments.transitionState(dep.id, 'BUILDING');

      // Cannot skip health check from BUILDING -> READY
      assert.throws(
        () => ctx.repos.deployments.transitionState(dep.id, 'READY'),
        StateTransitionError,
      );
      assert.equal(ctx.repos.deployments.findActiveForApplication(app1.id)?.id, dep.id);
      assert.equal(ctx.repos.deployments.getEvents(dep.id).length, 5);

      // Build logs: monotonic sequence & automatic redaction
      const l1 = ctx.repos.buildLogs.append({
        deploymentId: dep.id,
        stream: 'stdout',
        line: 'Cloning https://user:ghp_1234567890abcdefghij1234@github.com/org/repo.git',
      });
      const l2 = ctx.repos.buildLogs.append({
        deploymentId: dep.id,
        stream: 'stderr',
        line: 'Using customSecretVal99',
        extraSecrets: ['customSecretVal99'],
      });
      assert.equal(l1.sequence, 1);
      assert.equal(l2.sequence, 2);
      assert.equal(l1.line.includes('ghp_'), false);
      assert.equal(l2.line.includes(REDACTED), true);
      assert.equal(ctx.repos.buildLogs.list(dep.id, { afterSequence: 1 }).length, 1);

      // Ports: unique active allocation + reuse after release
      const p1 = ctx.repos.ports.allocateNextInRange({
        rangeStart: 31000,
        rangeEnd: 31001,
        applicationId: app1.id,
        purpose: 'app',
      });
      assert.equal(p1.port, 31000);
      assert.throws(
        () =>
          ctx.repos.ports.allocateSpecific({
            port: 31000,
            applicationId: app2.id,
            purpose: 'app',
          }),
        ConflictError,
      );
      const p2 = ctx.repos.ports.allocateNextInRange({
        rangeStart: 31000,
        rangeEnd: 31001,
        applicationId: app2.id,
        purpose: 'app',
      });
      assert.equal(p2.port, 31001);
      assert.throws(
        () =>
          ctx.repos.ports.allocateNextInRange({
            rangeStart: 31000,
            rangeEnd: 31001,
            purpose: 'candidate',
          }),
        ConflictError,
      );
      ctx.repos.ports.releasePort(31000);
      const p3 = ctx.repos.ports.allocateNextInRange({
        rangeStart: 31000,
        rangeEnd: 31001,
        purpose: 'candidate',
      });
      assert.equal(p3.port, 31000);

      // Domains & expiring certificates
      const dom = ctx.repos.domains.create({
        applicationId: app1.id,
        hostname: 'App.Example.com',
        isPrimary: true,
      });
      assert.equal(dom.hostname, 'app.example.com');
      assert.throws(
        () => ctx.repos.domains.create({ applicationId: app2.id, hostname: 'app.example.com' }),
        ConflictError,
      );
      ctx.repos.domains.upsertCertificate({
        domainId: dom.id,
        hostname: dom.hostname,
        provider: 'acme_dns01',
        status: 'expiring',
        expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      });
      assert.equal(
        ctx.repos.domains.listExpiringCertificates(new Date(Date.now() + 7 * 86_400_000).toISOString()).length,
        1,
      );

      // Audit logs: automatic secret redaction
      const aud = ctx.repos.auditLogs.record({
        actorId: owner.id,
        actorRole: owner.role,
        action: 'env.updated',
        resourceType: 'application',
        resourceId: app1.id,
        summary: 'Updated password=verySecretPassword1',
        metadata: { key: 'DB_SECRET', apiKey: 'raw-key-value' },
      });
      assert.equal(aud.summary.includes('verySecretPassword1'), false);
      assert.equal(aud.metadata?.apiKey, REDACTED);

      // Encrypted settings bound to setting:<key> AAD
      ctx.repos.settings.set('smtp_auth', { user: 'mailer', pass: 'smtp-secret' }, { encrypted: true });
      const rawSetting = ctx.db
        .prepare("SELECT value_json FROM platform_settings WHERE key = 'smtp_auth'")
        .get() as { value_json: string };
      assert.equal(rawSetting.value_json.includes('smtp-secret'), false);
      assert.deepEqual(ctx.repos.settings.get('smtp_auth'), { user: 'mailer', pass: 'smtp-secret' });

      // Webhooks: atomic replay protection
      const wh1 = ctx.repos.webhooks.recordDelivery({
        provider: 'github',
        deliveryId: 'dlv-001',
        eventType: 'push',
        signatureValid: true,
        payloadSha256: 'abc',
      });
      const wh2 = ctx.repos.webhooks.recordDelivery({
        provider: 'github',
        deliveryId: 'dlv-001',
        eventType: 'push',
        signatureValid: true,
        payloadSha256: 'abc',
      });
      assert.equal(wh1.duplicate, false);
      assert.equal(wh2.duplicate, true);

      // Git credentials: encrypted, metadata-only listing, AAD-bound
      const gcred = ctx.repos.gitCredentials.create({
        provider: 'github',
        label: 'Deploy Token',
        username: 'x-access-token',
        secret: 'ghp_superSecretTokenValue123456',
        scopes: ['repo'],
        createdBy: owner.id,
      });
      const gcredList = ctx.repos.gitCredentials.listMetadata('github');
      assert.equal(gcredList.length, 1);
      assert.equal('secret' in gcredList[0]!, false);
      assert.equal(JSON.stringify(gcredList).includes('ghp_superSecretTokenValue'), false);
      assert.equal(ctx.repos.gitCredentials.getDecryptedSecret(gcred.id).secret, 'ghp_superSecretTokenValue123456');
      ctx.repos.gitCredentials.touchLastUsed(gcred.id);
      assert.notEqual(ctx.repos.gitCredentials.findMetadataById(gcred.id)?.lastUsedAt, null);

      // Repositories: webhook secret encrypted & never leaked in record
      const repo = ctx.repos.repositories.upsert({
        applicationId: app1.id,
        provider: 'github',
        remoteUrl: 'https://github.com/acme/web.git',
        owner: 'acme',
        name: 'web',
        defaultBranch: 'main',
        webhookSecret: 'whsec_topSecretWebhook123',
        credentialId: gcred.id,
        autoDeploy: true,
      });
      assert.equal(repo.hasWebhookSecret, true);
      assert.equal(JSON.stringify(repo).includes('whsec_topSecretWebhook123'), false);
      assert.equal(ctx.repos.repositories.getDecryptedWebhookSecret(repo.id), 'whsec_topSecretWebhook123');
      // Re-bind AAD when provider changes without resetting webhook secret
      const repoUpdated = ctx.repos.repositories.upsert({
        applicationId: app1.id,
        provider: 'gitlab',
        remoteUrl: 'https://gitlab.com/acme/web.git',
      });
      assert.equal(ctx.repos.repositories.getDecryptedWebhookSecret(repoUpdated.id), 'whsec_topSecretWebhook123');

      // Runtimes: uniqueness and referencing application count
      const rt = ctx.repos.runtimes.create({
        runtimeName: 'node',
        version: '22.14.0',
        arch: 'x64',
        glibcMin: '2.28',
        installPath: '/home/u/.local/share/meowdeploy/runtimes/node/22.14.0-x64',
        sha256: 'a'.repeat(64),
        status: 'installing',
      });
      assert.throws(
        () =>
          ctx.repos.runtimes.create({
            runtimeName: 'node',
            version: '22.14.0',
            arch: 'x64',
            installPath: '/other',
          }),
        ConflictError,
      );
      ctx.repos.runtimes.updateStatus(rt.id, 'ready');
      assert.equal(ctx.repos.runtimes.findBySpec('node', '22.14.0', 'x64')?.status, 'ready');
      assert.equal(ctx.repos.runtimes.countReferencingApplications(rt.id), 0);
      ctx.repos.applications.update(app1.id, { runtimeId: rt.id });
      assert.equal(ctx.repos.runtimes.countReferencingApplications(rt.id), 1);
      ctx.repos.applications.update(app1.id, { runtimeId: null });
      ctx.repos.runtimes.delete(rt.id);
      assert.equal(ctx.repos.runtimes.findById(rt.id), null);
    } finally {
      ctx.close();
    }
  });
});
