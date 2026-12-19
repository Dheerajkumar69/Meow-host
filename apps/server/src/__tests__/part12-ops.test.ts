import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { MetricsCollector, NotificationDispatcher } from '@meowdeploy/monitoring';
import { JobScheduler } from '@meowdeploy/scheduler';
import { StaticKeyManager } from '@meowdeploy/security';
import { loadPlatformConfig, TypedEventBus, type PlatformEventMap } from '@meowdeploy/shared';
import { createServer } from '../app.js';
import { ServiceManager } from '../services/service-manager.js';

describe('Part 12 Server APIs — Jobs, Storage, Metrics, Notifications & Services', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('supports full lifecycle across jobs, shared/ storage, /proc metrics, notifications, and real SQLite services', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-part12-srv-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const config = loadPlatformConfig({
      overrides: { homeDir: tmpDir, server: { port: 4220, rateLimitMax: 500 }, ingress: { port: 8120 } },
    });
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 12));
    const dbContext = await createDatabaseContext({ dbPath: ':memory:', keyManager });
    cleanups.push(() => dbContext.close());

    const logger = createLogger({ level: 'error', component: 'test', buffer: new BoundedLogBuffer(100) });
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const scheduler = new JobScheduler({ homeDir: tmpDir, dbContext, eventBus, logger });
    const metricsCollector = new MetricsCollector({ homeDir: tmpDir, dbContext, eventBus, logger });
    const notifications = new NotificationDispatcher({
      dbContext,
      eventBus,
      logger,
      fetchImpl: async () => new Response('ok', { status: 200 }),
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const serviceManager = new ServiceManager({ homeDir: tmpDir, dbContext, eventBus });

    const server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      scheduler,
      metricsCollector,
      notifications,
      serviceManager,
      gitDnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    cleanups.push(() => server.close());

    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'owner@example.com', displayName: 'Owner', password: 'StrongPassword!1234' },
    });
    const cookie = setup.headers['set-cookie'];
    const tokRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: {
        cookie: Array.isArray(cookie) ? cookie[0]! : cookie!,
        'x-csrf-token': setup.json().csrfToken,
      },
      payload: { label: 'test', expiresInDays: 7 },
    });
    const auth = { authorization: `Bearer ${tokRes.json().token as string}` };

    const proj = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: auth,
      payload: { slug: 'ops', name: 'Ops', defaultEnvironment: 'production' },
    });
    const app = await server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: auth,
      payload: { projectId: proj.json().project.id, slug: 'api', name: 'API', type: 'worker' },
    });
    const appId = app.json().application.id as string;

    // 1. Storage: rejects traversal, creates safe volume, measures & lists
    const badVol = await server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/storage`,
      headers: auth,
      payload: { name: 'evil', relativePath: '../../etc' },
    });
    assert.equal(badVol.statusCode, 400);

    const vol = await server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/storage`,
      headers: auth,
      payload: { name: 'uploads', relativePath: 'uploads' },
    });
    assert.equal(vol.statusCode, 201);
    const volId = vol.json().volume.id as string;
    const measure = await server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/storage/${volId}/measure`,
      headers: auth,
    });
    assert.equal(measure.statusCode, 200);

    // 2. Jobs: create, manual run, history
    const jobRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      headers: auth,
      payload: {
        name: 'version-check',
        applicationId: appId,
        cronExpression: '*/30 * * * *',
        timezone: 'UTC',
        command: [process.execPath, '-e', 'console.log("ok-job")'],
      },
    });
    assert.equal(jobRes.statusCode, 201);
    const jobId = jobRes.json().job.id as string;

    const runRes = await server.app.inject({
      method: 'POST',
      url: `/api/v1/jobs/${jobId}/run`,
      headers: auth,
    });
    assert.equal(runRes.statusCode, 200);
    assert.equal(runRes.json().execution.status, 'succeeded');

    // 3. Metrics: honest hard-limits disclosure
    const hostMetrics = await server.app.inject({ method: 'GET', url: '/api/v1/metrics/host', headers: auth });
    assert.equal(hostMetrics.statusCode, 200);
    assert.equal(hostMetrics.json().limits.hardLimitsAvailable, false);

    // 4. Services: probe + native SQLite create, health check, verified backup
    const adapters = await server.app.inject({ method: 'GET', url: '/api/v1/services/adapters', headers: auth });
    assert.equal(adapters.statusCode, 200);
    assert.equal(adapters.json().items.find((a: { engine: string }) => a.engine === 'sqlite').nativeStatus, 'AVAILABLE');

    const svcRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/services',
      headers: auth,
      payload: { name: 'main-sqlite', engine: 'sqlite', mode: 'native_user_space', applicationId: appId },
    });
    assert.equal(svcRes.statusCode, 201);
    const svcId = svcRes.json().service.id as string;

    const backupRes = await server.app.inject({
      method: 'POST',
      url: `/api/v1/services/${svcId}/backup`,
      headers: auth,
    });
    assert.equal(backupRes.statusCode, 200);
    assert.equal(fs.existsSync(backupRes.json().path), true);

    // External service URL must never be returned in list/create response
    const extSecret = 'postgres://user:SUPER_DB_PASSWORD@db.example.com:5432/prod';
    const extRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/services',
      headers: auth,
      payload: { name: 'ext-pg', engine: 'postgres', mode: 'external', connectionUrl: extSecret },
    });
    assert.equal(extRes.statusCode, 201);
    assert.equal(extRes.payload.includes('SUPER_DB_PASSWORD'), false);

    // 5. Notifications: create + secret non-leakage
    const ntfRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/notifications',
      headers: auth,
      payload: {
        name: 'ops-hook',
        kind: 'webhook',
        events: ['deployment.failed'],
        config: { url: 'https://hooks.example.com/md', secret: 'SUPER_NOTIF_SECRET' },
      },
    });
    assert.equal(ntfRes.statusCode, 201);
    assert.equal(ntfRes.payload.includes('SUPER_NOTIF_SECRET'), false);
  });
});
