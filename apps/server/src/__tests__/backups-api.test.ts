import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BackupService, UpdateManager } from '@meowdeploy/backup';
import { createDatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ensureAppDirectories,
  ensurePlatformDirectories,
  getPlatformPaths,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer } from '../app.js';

describe('Part 13 Server APIs — Backups & Updates', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupEnv() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bkp-api-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    ensurePlatformDirectories(tmpDir);
    const paths = getPlatformPaths(tmpDir);

    const config = loadPlatformConfig({
      overrides: {
        homeDir: tmpDir,
        server: { port: 4230, rateLimitMax: 500 },
        ingress: { port: 8130 },
      },
    });
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 23));
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    cleanups.push(() => dbContext.close());

    const logger = createLogger({
      level: 'error',
      component: 'test',
      buffer: new BoundedLogBuffer(100),
    });
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const backupService = new BackupService({ homeDir: tmpDir, dbContext, logger, eventBus });
    const updateManager = new UpdateManager({
      homeDir: tmpDir,
      currentVersion: '0.1.0',
      backupService,
      logger,
    });

    const server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      backupService,
      updateManager,
    });
    cleanups.push(() => server.close());

    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'owner@example.com', displayName: 'Owner', password: 'StrongPassword!1234' },
    });
    const ownerCookie = Array.isArray(setup.headers['set-cookie'])
      ? setup.headers['set-cookie'][0]!
      : setup.headers['set-cookie']!;
    const ownerCsrf = setup.json().csrfToken as string;

    const tokRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { cookie: ownerCookie, 'x-csrf-token': ownerCsrf },
      payload: { label: 'owner-cli', expiresInDays: 7 },
    });
    const ownerAuth = { authorization: `Bearer ${tokRes.json().token as string}` };

    // Create a developer user and read_only user to verify RBAC.
    await server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: ownerAuth,
      payload: {
        email: 'dev@example.com',
        displayName: 'Dev',
        password: 'DevPassword!12345',
        role: 'developer',
      },
    });
    const devLogin = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'dev@example.com', password: 'DevPassword!12345' },
    });
    const devCookie = Array.isArray(devLogin.headers['set-cookie'])
      ? devLogin.headers['set-cookie'][0]!
      : devLogin.headers['set-cookie']!;
    const devCsrf = devLogin.json().csrfToken as string;

    return { tmpDir, server, dbContext, ownerAuth, ownerCookie, ownerCsrf, devCookie, devCsrf };
  }

  it('supports backup CRUD, verify, offline-DB-restore guard, online volume restore, prune, export, and update status', async () => {
    const { tmpDir, server, ownerAuth, ownerCookie, devCookie, devCsrf } = await setupEnv();

    // Health details expose backups & updater capabilities honestly.
    const health = await server.app.inject({
      method: 'GET',
      url: '/api/v1/health/details',
      headers: ownerAuth,
    });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().capabilities.backups, 'AVAILABLE');
    assert.equal(health.json().capabilities.updater, 'AVAILABLE_WITH_CONFIGURATION');

    // Developer lacks backups:read & backups:write.
    const devList = await server.app.inject({
      method: 'GET',
      url: '/api/v1/backups',
      headers: { cookie: devCookie },
    });
    assert.equal(devList.statusCode, 403);
    const devCreate = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: { cookie: devCookie, 'x-csrf-token': devCsrf },
      payload: { kind: 'database' },
    });
    assert.equal(devCreate.statusCode, 403);

    // Cookie mutation without CSRF token is rejected.
    const noCsrf = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: { cookie: ownerCookie },
      payload: { kind: 'database' },
    });
    assert.equal(noCsrf.statusCode, 403);

    // Create project, app, secret env var, and shared volume file.
    const proj = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: ownerAuth,
      payload: { slug: 'ops', name: 'Ops', defaultEnvironment: 'production' },
    });
    const appRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: ownerAuth,
      payload: { projectId: proj.json().project.id, slug: 'web', name: 'Web', type: 'static' },
    });
    const appId = appRes.json().application.id as string;

    const secretSentinel = 'API_SENTINEL_DO_NOT_LEAK_XYZ';
    await server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/env`,
      headers: ownerAuth,
      payload: {
        environment: 'production',
        key: 'SECRET_KEY',
        value: secretSentinel,
        scope: 'runtime',
        isSecret: true,
      },
    });

    const appPaths = ensureAppDirectories(tmpDir, appId);
    fs.writeFileSync(path.join(appPaths.shared, 'state.json'), '{"v":1}');

    // 1. Create database backup.
    const dbCreate = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: ownerAuth,
      payload: { kind: 'database', notes: 'nightly' },
    });
    assert.equal(dbCreate.statusCode, 201);
    const dbBackupId = dbCreate.json().backup.id as string;

    // Online DB restore returns 409 Conflict with exact offline CLI command.
    const onlineDbRestore = await server.app.inject({
      method: 'POST',
      url: `/api/v1/backups/${dbBackupId}/restore`,
      headers: ownerAuth,
      payload: { confirm: true },
    });
    assert.equal(onlineDbRestore.statusCode, 409);
    assert.ok(onlineDbRestore.json().error.details.offlineCommand.includes(dbBackupId));

    // Deleting last verified DB backup returns 409.
    const delLast = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/backups/${dbBackupId}`,
      headers: ownerAuth,
    });
    assert.equal(delLast.statusCode, 409);

    // 2. Create volume backup, mutate file, restore online.
    const volCreate = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: ownerAuth,
      payload: { kind: 'volume', applicationId: appId },
    });
    assert.equal(volCreate.statusCode, 201);
    const volBackupId = volCreate.json().backup.id as string;
    fs.writeFileSync(path.join(appPaths.shared, 'state.json'), '{"v":999}');

    const volRestore = await server.app.inject({
      method: 'POST',
      url: `/api/v1/backups/${volBackupId}/restore`,
      headers: ownerAuth,
      payload: { confirm: true, createSafetyBackup: true },
    });
    assert.equal(volRestore.statusCode, 200);
    assert.equal(fs.readFileSync(path.join(appPaths.shared, 'state.json'), 'utf8'), '{"v":1}');

    // 3. Create full backup and verify.
    const fullCreate = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: ownerAuth,
      payload: { kind: 'full' },
    });
    assert.equal(fullCreate.statusCode, 201);
    assert.ok(fullCreate.json().warning.includes('keyring.json'));
    const fullVerify = await server.app.inject({
      method: 'POST',
      url: `/api/v1/backups/${fullCreate.json().backup.id}/verify`,
      headers: ownerAuth,
    });
    assert.equal(fullVerify.statusCode, 200);
    assert.equal(fullVerify.json().ok, true);

    // 4. Redacted metadata export contains zero secrets.
    const exp = await server.app.inject({
      method: 'GET',
      url: '/api/v1/backups/export',
      headers: ownerAuth,
    });
    assert.equal(exp.statusCode, 200);
    assert.equal(exp.headers['cache-control'], 'no-store');
    assert.equal(exp.body.includes(secretSentinel), false);

    // 5. Update status & check (unconfigured returns honest configured=false).
    const updStatus = await server.app.inject({
      method: 'GET',
      url: '/api/v1/updates/status',
      headers: ownerAuth,
    });
    assert.equal(updStatus.statusCode, 200);
    assert.equal(updStatus.json().installLayout, 'source_checkout');

    const updCheck = await server.app.inject({
      method: 'POST',
      url: '/api/v1/updates/check',
      headers: ownerAuth,
      payload: {},
    });
    assert.equal(updCheck.statusCode, 200);
    assert.equal(updCheck.json().configured, false);

    // Rollback on source_checkout returns 409 honestly.
    const updRollback = await server.app.inject({
      method: 'POST',
      url: '/api/v1/updates/rollback',
      headers: ownerAuth,
      payload: { confirm: true },
    });
    assert.equal(updRollback.statusCode, 409);

    // 6. Prune endpoint works.
    const prune = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups/prune',
      headers: ownerAuth,
      payload: { keepDatabase: 1, keepVolume: 1, keepFull: 1 },
    });
    assert.equal(prune.statusCode, 200);

    // 7. Audit log captured backup actions without secrets.
    const audit = await server.app.inject({
      method: 'GET',
      url: '/api/v1/audit?resourceType=backup',
      headers: ownerAuth,
    });
    assert.equal(audit.statusCode, 200);
    assert.ok(audit.json().total >= 4);
    assert.equal(JSON.stringify(audit.json()).includes(secretSentinel), false);
  });
});
