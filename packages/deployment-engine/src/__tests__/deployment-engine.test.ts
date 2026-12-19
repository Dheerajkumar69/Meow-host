import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { PortAllocator, ProcessSupervisor } from '@meowdeploy/process-manager';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ConflictError,
  ensureAppDirectories,
  ensurePlatformDirectories,
  getAppPaths,
  REDACTED,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import {
  createInProcessSupervisorAdapter,
  DeploymentEngine,
  readCurrentReleaseId,
} from '../index.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 2_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
  });
}

async function createEnv(opts?: {
  portStart?: number;
  portEnd?: number;
  retention?: number;
  buildTimeoutMs?: number;
}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dep-'));
  const paths = ensurePlatformDirectories(homeDir);
  const km = new StaticKeyManager(crypto.randomBytes(32), 'k1');
  const dbContext = await createDatabaseContext({
    dbPath: paths.databaseFile,
    keyManager: km,
    backupDir: paths.databaseBackups,
    backupBaseDir: homeDir,
  });
  const logger = createLogger({ buffer: new BoundedLogBuffer(500) });
  const eventBus = new TypedEventBus<PlatformEventMap>();
  const portAllocator = new PortAllocator({
    portsRepo: dbContext.repos.ports,
    rangeStart: opts?.portStart ?? 31500,
    rangeEnd: opts?.portEnd ?? 31550,
  });
  const supervisor = new ProcessSupervisor({
    processesRepo: dbContext.repos.processes,
    portAllocator,
    logger,
    eventBus,
    defaultGracefulTimeoutMs: 1_500,
  });
  const engine = new DeploymentEngine({
    homeDir,
    dbContext,
    eventBus,
    logger,
    supervisor: createInProcessSupervisorAdapter(supervisor),
    deploymentRetentionCount: opts?.retention ?? 2,
    buildTimeoutMs: opts?.buildTimeoutMs ?? 30_000,
    gracefulStopTimeoutMs: 1_500,
    healthCheckPollOverrideMs: 60,
    candidateHealthTimeoutMs: 5_000,
  });

  cleanups.push(async () => {
    await engine.shutdown();
    await supervisor.shutdown();
    eventBus.removeAllListeners();
    dbContext.close();
    logger.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  const project = dbContext.repos.projects.create({ slug: 'demo', name: 'Demo' });
  return { homeDir, dbContext, eventBus, supervisor, engine, project };
}

function writeNodeServerSource(dir: string, version: string, options?: {
  healthStatus?: number;
  buildFail?: boolean;
  buildDelayMs?: number;
  logSecretLeak?: string;
}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'demo-srv',
      type: 'module',
      scripts: { build: 'node build.mjs', start: 'node server.mjs' },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'build.mjs'),
    options?.buildFail
      ? `console.error("build boom secret=${options.logSecretLeak ?? 'none'}"); process.exit(2);`
      : options?.buildDelayMs
        ? `console.log("slow build started"); setTimeout(() => process.exit(0), ${options.buildDelayMs});`
        : `
          import fs from 'node:fs';
          fs.writeFileSync('build-env.json', JSON.stringify({
            buildVar: process.env.BUILD_ONLY ?? null,
            runtimeVar: process.env.RUNTIME_SECRET ?? null,
          }));
          console.log('built ${version} leak=${options?.logSecretLeak ?? 'none'}');
        `,
  );
  fs.writeFileSync(
    path.join(dir, 'server.mjs'),
    `
      import fs from 'node:fs';
      import http from 'node:http';
      import path from 'node:path';
      const port = Number(process.env.PORT);
      const sharedFile = path.join(process.env.MEOWDEPLOY_SHARED_DIR, 'state.txt');
      http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(${options?.healthStatus ?? 200}, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: ${(options?.healthStatus ?? 200) === 200}, version: '${version}' }));
          return;
        }
        const shared = fs.existsSync(sharedFile) ? fs.readFileSync(sharedFile, 'utf8') : 'empty';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '${version}',
          runtimeSecretPresent: Boolean(process.env.RUNTIME_SECRET),
          buildOnlyPresent: Boolean(process.env.BUILD_ONLY),
          shared,
          releaseId: process.env.MEOWDEPLOY_RELEASE_ID,
        }));
      }).listen(port, '127.0.0.1');
    `,
  );
}

describe('@meowdeploy/deployment-engine — full lifecycle', () => {
  it('deploys a static site with zero build and promotes atomically', async () => {
    const env = await createEnv();
    const app = env.dbContext.repos.applications.create({
      projectId: env.project.id,
      slug: 'static-site',
      name: 'Static Site',
      type: 'static',
    });
    const src = path.join(env.homeDir, 'src-static');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'index.html'), '<h1>Hello Static</h1>');

    const states: string[] = [];
    env.eventBus.on('deployment.state_changed', (evt) => {
      if (evt.appId === app.id) states.push(evt.to);
    });

    const res = await env.engine.triggerDeployment({
      applicationId: app.id,
      localSourceDir: src,
    });
    await env.engine.waitForIdle(res.deploymentId);

    const dep = env.dbContext.repos.deployments.findById(res.deploymentId)!;
    assert.equal(dep.state, 'READY');
    assert.ok(states.includes('PROMOTING'));
    assert.equal(states.includes('STARTING_CANDIDATE'), false);

    const appPaths = getAppPaths(env.homeDir, app.id);
    assert.equal(readCurrentReleaseId(appPaths), dep.releaseId);
    assert.equal(
      fs.readFileSync(path.join(appPaths.current, 'index.html'), 'utf8'),
      '<h1>Hello Static</h1>',
    );
  });

  it('deploys v1, upgrades to v2 zero-downtime, preserves v1 on failed build & bad health check, and rolls back without rebuild', async () => {
    const env = await createEnv({ retention: 2 });
    const runtimeSecret = 'rtSecretSuperSensitive987654';
    const app = env.dbContext.repos.applications.create({
      projectId: env.project.id,
      slug: 'api-srv',
      name: 'API Server',
      type: 'server',
      installCommand: null,
      buildCommand: 'node build.mjs',
      startCommand: 'node server.mjs',
      healthCheck: {
        type: 'http',
        path: '/health',
        intervalMs: 1_000,
        timeoutMs: 1_000,
        successThreshold: 1,
        failureThreshold: 2,
        startupGracePeriodMs: 200,
      },
    });
    env.dbContext.repos.environments.setVariable({
      applicationId: app.id,
      environment: 'production',
      scope: 'build',
      key: 'BUILD_ONLY',
      value: 'build-flag-1',
      isSecret: false,
    });
    env.dbContext.repos.environments.setVariable({
      applicationId: app.id,
      environment: 'production',
      scope: 'runtime',
      key: 'RUNTIME_SECRET',
      value: runtimeSecret,
      isSecret: true,
    });

    const appPaths = ensureAppDirectories(env.homeDir, app.id);
    fs.writeFileSync(path.join(appPaths.shared, 'state.txt'), 'persisted-data-1');

    // 1. Deploy v1
    const srcV1 = path.join(env.homeDir, 'src-v1');
    writeNodeServerSource(srcV1, 'v1', { logSecretLeak: runtimeSecret });
    const d1 = await env.engine.triggerDeployment({ applicationId: app.id, localSourceDir: srcV1 });
    await env.engine.waitForIdle(d1.deploymentId);

    const dep1 = env.dbContext.repos.deployments.findById(d1.deploymentId)!;
    assert.equal(dep1.state, 'READY');
    assert.ok(dep1.internalPort);
    const v1Resp = await httpGet(`http://127.0.0.1:${dep1.internalPort}/`);
    const v1Body = JSON.parse(v1Resp.body) as Record<string, unknown>;
    assert.equal(v1Body.version, 'v1');
    assert.equal(v1Body.runtimeSecretPresent, true);
    assert.equal(v1Body.buildOnlyPresent, false);
    assert.equal(v1Body.shared, 'persisted-data-1');

    // Verify build phase did NOT see runtime secret and logs redacted it.
    const buildEnvDump = JSON.parse(
      fs.readFileSync(path.join(appPaths.releases, dep1.releaseId, 'build-env.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(buildEnvDump.buildVar, 'build-flag-1');
    assert.equal(buildEnvDump.runtimeVar, null);
    const logs1 = env.dbContext.repos.buildLogs.list(dep1.id);
    assert.equal(logs1.some((l) => l.line.includes(runtimeSecret)), false);
    assert.equal(logs1.some((l) => l.line.includes(REDACTED)), true);

    const v1Pid = env.supervisor.getStatus(app.id)!.pid;

    // 2. Upgrade to v2
    const srcV2 = path.join(env.homeDir, 'src-v2');
    writeNodeServerSource(srcV2, 'v2');
    const d2 = await env.engine.triggerDeployment({ applicationId: app.id, localSourceDir: srcV2 });
    await env.engine.waitForIdle(d2.deploymentId);
    const dep2 = env.dbContext.repos.deployments.findById(d2.deploymentId)!;
    assert.equal(dep2.state, 'READY');
    assert.equal(readCurrentReleaseId(appPaths), dep2.releaseId);
    assert.notEqual(env.supervisor.getStatus(app.id)!.pid, v1Pid);
    assert.equal(JSON.parse((await httpGet(`http://127.0.0.1:${dep2.internalPort}/`)).body).version, 'v2');
    // Old v1 port released!
    assert.equal(env.dbContext.repos.ports.findActiveByPort(dep1.internalPort!), null);

    // 3. Failed build preserves v2 untouched!
    const srcBadBuild = path.join(env.homeDir, 'src-bad-build');
    writeNodeServerSource(srcBadBuild, 'v3-bad', { buildFail: true, logSecretLeak: runtimeSecret });
    const d3 = await env.engine.triggerDeployment({ applicationId: app.id, localSourceDir: srcBadBuild });
    await env.engine.waitForIdle(d3.deploymentId);
    const dep3 = env.dbContext.repos.deployments.findById(d3.deploymentId)!;
    assert.equal(dep3.state, 'FAILED');
    assert.equal(dep3.exitCode, 2);
    assert.equal(readCurrentReleaseId(appPaths), dep2.releaseId);
    assert.equal(JSON.parse((await httpGet(`http://127.0.0.1:${dep2.internalPort}/`)).body).version, 'v2');
    assert.equal(
      env.dbContext.repos.buildLogs.list(dep3.id).some((l) => l.line.includes(runtimeSecret)),
      false,
    );

    // 4. Failed candidate health check (HTTP 503) stops candidate, releases port, preserves v2!
    const srcUnhealthy = path.join(env.homeDir, 'src-unhealthy');
    writeNodeServerSource(srcUnhealthy, 'v4-503', { healthStatus: 503 });
    const d4 = await env.engine.triggerDeployment({ applicationId: app.id, localSourceDir: srcUnhealthy });
    await env.engine.waitForIdle(d4.deploymentId);
    const dep4 = env.dbContext.repos.deployments.findById(d4.deploymentId)!;
    assert.equal(dep4.state, 'FAILED');
    assert.equal(readCurrentReleaseId(appPaths), dep2.releaseId);
    assert.equal(env.dbContext.repos.ports.findActiveByPort(dep4.internalPort!), null);
    assert.equal(JSON.parse((await httpGet(`http://127.0.0.1:${dep2.internalPort}/`)).body).version, 'v2');

    // 5. Rollback to v1 WITHOUT rebuilding, preserving shared data!
    const rb = await env.engine.rollbackDeployment({ deploymentId: dep1.id });
    await env.engine.waitForIdle(rb.deploymentId);
    const rbDep = env.dbContext.repos.deployments.findById(rb.deploymentId)!;
    assert.equal(rbDep.state, 'READY');
    assert.equal(rbDep.sourceType, 'rollback');
    assert.equal(readCurrentReleaseId(appPaths), dep1.releaseId);
    const rbBody = JSON.parse((await httpGet(`http://127.0.0.1:${rbDep.internalPort}/`)).body) as Record<string, unknown>;
    assert.equal(rbBody.version, 'v1');
    assert.equal(rbBody.shared, 'persisted-data-1');

    // Verify listReleases reports current release and rollback availability.
    const releases = env.engine.listReleases(app.id);
    assert.equal(releases.find((r) => r.releaseId === dep1.releaseId)?.isCurrent, true);
    assert.equal(releases.find((r) => r.releaseId === dep2.releaseId)?.canRollback, true);
  });

  it('rejects concurrent deployments (409), supports cancellation, and recovers abandoned deployments', async () => {
    const env = await createEnv({ portStart: 31560, portEnd: 31580 });
    const app = env.dbContext.repos.applications.create({
      projectId: env.project.id,
      slug: 'cancel-app',
      name: 'Cancel App',
      type: 'static',
      installCommand: null,
      buildCommand: 'node build.mjs',
    });
    const srcSlow = path.join(env.homeDir, 'src-slow');
    writeNodeServerSource(srcSlow, 'slow', { buildDelayMs: 10_000 });

    const d1 = await env.engine.triggerDeployment({ applicationId: app.id, localSourceDir: srcSlow });
    await assert.rejects(
      () => env.engine.triggerDeployment({ applicationId: app.id, localSourceDir: srcSlow }),
      ConflictError,
    );

    const cancelled = await env.engine.cancelDeployment({ deploymentId: d1.deploymentId });
    assert.equal(cancelled.state, 'CANCELLED');

    // Crash recovery: synthetic BUILDING deployment -> FAILED & dead candidate port released.
    const stuckBuild = env.dbContext.repos.deployments.create({
      applicationId: app.id,
      sourceType: 'cli',
    });
    env.dbContext.repos.deployments.transitionState(stuckBuild.id, 'QUEUED');
    env.dbContext.repos.deployments.transitionState(stuckBuild.id, 'FETCHING_SOURCE');
    env.dbContext.repos.deployments.transitionState(stuckBuild.id, 'PREPARING_ENVIRONMENT');
    env.dbContext.repos.deployments.transitionState(stuckBuild.id, 'BUILDING');
    env.dbContext.repos.ports.allocateSpecific({
      port: 31579,
      applicationId: app.id,
      deploymentId: stuckBuild.id,
      purpose: 'candidate',
    });

    const rec1 = env.engine.recoverAbandonedDeployments();
    assert.deepEqual(rec1.markedFailed, [stuckBuild.id]);
    assert.equal(rec1.candidatePortsReleased, 1);
    assert.equal(env.dbContext.repos.deployments.findById(stuckBuild.id)?.state, 'FAILED');

    // Crash recovery: synthetic PROMOTING whose current symlink ALREADY points to release -> READY!
    const appPaths = ensureAppDirectories(env.homeDir, app.id);
    const stuckPromote = env.dbContext.repos.deployments.create({
      applicationId: app.id,
      sourceType: 'cli',
    });
    fs.mkdirSync(path.join(appPaths.releases, stuckPromote.releaseId), { recursive: true });
    fs.symlinkSync(path.join('releases', stuckPromote.releaseId), appPaths.current);
    env.dbContext.repos.deployments.transitionState(stuckPromote.id, 'QUEUED');
    env.dbContext.repos.deployments.transitionState(stuckPromote.id, 'FETCHING_SOURCE');
    env.dbContext.repos.deployments.transitionState(stuckPromote.id, 'PREPARING_ENVIRONMENT');
    env.dbContext.repos.deployments.transitionState(stuckPromote.id, 'PREPARING_RELEASE');
    env.dbContext.repos.deployments.transitionState(stuckPromote.id, 'PROMOTING');

    const rec2 = env.engine.recoverAbandonedDeployments();
    assert.deepEqual(rec2.finalizedReady, [stuckPromote.id]);
    assert.equal(env.dbContext.repos.deployments.findById(stuckPromote.id)?.state, 'READY');
  });
});
