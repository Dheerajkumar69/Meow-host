import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BackupService, createSafeTarGzArchive, UpdateManager } from '@meowdeploy/backup';
import { createDatabaseContext } from '@meowdeploy/database';
import {
  createInProcessSupervisorAdapter,
  DeploymentEngine,
  readCurrentReleaseId,
} from '@meowdeploy/deployment-engine';
import { DomainManager } from '@meowdeploy/domain-manager';
import { IngressProxyServer } from '@meowdeploy/ingress-manager';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { PortAllocator, ProcessSupervisor } from '@meowdeploy/process-manager';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ensureAppDirectories,
  ensurePlatformDirectories,
  getAppPaths,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer } from '../app.js';
import { GitAutomationService } from '../services/git-automation.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function httpRequest(
  url: string,
  options: { hostHeader?: string; method?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? 'GET',
        timeout: 4_000,
        headers: options.hostHeader ? { host: options.hostHeader } : {},
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout: ${url}`)));
    req.end();
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | false> | T | null | false,
  timeoutMs = 10_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function writeStaticSiteSource(dir: string, title: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'vite-like-static',
      type: 'module',
      scripts: { build: 'node build.mjs' },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'build.mjs'),
    `
      import fs from 'node:fs';
      import path from 'node:path';
      fs.mkdirSync('dist/assets', { recursive: true });
      fs.writeFileSync(
        path.join('dist', 'index.html'),
        '<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><script src="/assets/app.js"></script></body></html>'
      );
      fs.writeFileSync(path.join('dist/assets', 'app.js'), 'console.log("${title}");');
    `,
  );
}

function writeNodeAppSource(
  dir: string,
  version: string,
  opts: { failBuild?: boolean; secretHashKey?: string; leakSentinel?: string } = {},
): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'accept-node-app',
      type: 'module',
      scripts: { build: 'node build.mjs', start: 'node server.mjs' },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'build.mjs'),
    opts.failBuild
      ? `console.error('Simulated build failure for ${version}'); process.exit(1);`
      : `console.log('Built ${version} successfully');`,
  );
  fs.writeFileSync(
    path.join(dir, 'server.mjs'),
    `
      import crypto from 'node:crypto';
      import http from 'node:http';
      const port = Number(process.env.PORT);
      const secretVal = process.env.RUNTIME_TOKEN ?? '';
      const secretHash = secretVal
        ? crypto.createHash('sha256').update(secretVal).digest('hex').slice(0, 12)
        : null;
      ${opts.leakSentinel ? `console.log('runtime-attempt=' + secretVal);` : ''}
      http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, version: '${version}' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '${version}',
          pid: process.pid,
          releaseId: process.env.MEOWDEPLOY_RELEASE_ID,
          hasRuntimeToken: Boolean(secretVal),
          runtimeTokenHash: secretHash,
        }));
      }).listen(port, '127.0.0.1');
    `,
  );
}

describe('Part 14 Acceptance Suite — Workflows A–L (no-sudo, unprivileged Linux)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootFullPlatform(portBase: number) {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-accept-'));
    const paths = ensurePlatformDirectories(homeDir);
    const keyManager = new StaticKeyManager(crypto.randomBytes(32), 'k1');
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: homeDir,
    });
    const logBuffer = new BoundedLogBuffer(1_000);
    const logger = createLogger({ level: 'info', component: 'accept', buffer: logBuffer });
    const eventBus = new TypedEventBus<PlatformEventMap>();

    const portAllocator = new PortAllocator({
      portsRepo: dbContext.repos.ports,
      rangeStart: portBase,
      rangeEnd: portBase + 40,
      defaultHost: '127.0.0.1',
    });

    const supervisor = new ProcessSupervisor({
      processesRepo: dbContext.repos.processes,
      portAllocator,
      logger,
      eventBus,
      defaultGracefulTimeoutMs: 1_500,
    });

    const ingressPort = portBase + 45;
    const ingressManager = new IngressProxyServer({
      mode: 'user_space',
      host: '127.0.0.1',
      port: ingressPort,
      logger,
    });
    const ingressStatus = await ingressManager.start();
    assert.equal(ingressStatus.httpBound, true);

    const domainManager = new DomainManager({
      homeDir,
      dbContext,
      eventBus,
      ingressPort,
      onRoutesChanged(routes) {
        ingressManager.reloadRoutes(routes);
      },
    });
    const syncIngressRoutes = async () => {
      await domainManager.syncRoutes(ingressManager.getStatus().httpBound);
    };

    const deploymentEngine = new DeploymentEngine({
      homeDir,
      dbContext,
      eventBus,
      logger,
      supervisor: createInProcessSupervisorAdapter(supervisor),
      deploymentRetentionCount: 4,
      buildTimeoutMs: 30_000,
      gracefulStopTimeoutMs: 1_500,
      healthCheckPollOverrideMs: 50,
      candidateHealthTimeoutMs: 5_000,
      onReleasePromoted: () => syncIngressRoutes(),
    });

    const gitAutomation = new GitAutomationService({
      dbContext,
      eventBus,
      logger,
      domainManager,
      ingressManager,
      syncIngressRoutes,
      cleanupPreviewExecutor: (appId, prNumber) =>
        deploymentEngine.cleanupPreview(appId, prNumber),
    });

    const backupService = new BackupService({
      homeDir,
      dbContext,
      platformVersion: '0.1.0',
      logger,
      eventBus,
    });
    const updateManager = new UpdateManager({
      homeDir,
      currentVersion: '0.1.0',
      backupService,
      logger,
    });

    const config = loadPlatformConfig({
      overrides: {
        homeDir,
        server: { port: portBase + 46, rateLimitMax: 1000, authRateLimitMax: 100 },
        ingress: { port: ingressPort },
        appPortRange: { start: portBase, end: portBase + 40 },
      },
    });

    const server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      deploymentExecutor: deploymentEngine,
      supervisor: {
        ping: async () => ({
          ok: true,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          uptimeSeconds: Math.floor(process.uptime()),
          managedCount: supervisor.listStatuses().length,
          protocolVersion: 1,
        }),
        listProcesses: async () => supervisor.listStatuses(),
        getProcessStatus: async (appId) => supervisor.getStatus(appId),
        stopProcess: async (appId, ms) =>
          supervisor.stop(appId, ms !== undefined ? { gracefulTimeoutMs: ms } : undefined),
        restartProcess: async (appId, ms) =>
          supervisor.restart(appId, ms !== undefined ? { gracefulTimeoutMs: ms } : undefined),
        getProcessLogs: async (appId, limit) => supervisor.getLogs(appId, limit),
        getStartupCapabilities: async () => ({
          recommendedMode: 'manual',
          canSurviveSshDisconnect: false,
          canSurviveDashboardRestart: false,
          canRecoverAfterReboot: false,
          lingerEnabled: false,
          systemdUserAvailable: false,
          systemdUserDirWritable: false,
          crontabAvailable: false,
          providerStartupConfigured: false,
          adapters: [],
        }),
      },
      ingressManager,
      domainManager,
      syncIngressRoutes,
      gitAutomation,
      backupService,
      updateManager,
    });

    let activeSupervisor = supervisor;
    let activeEngine = deploymentEngine;
    cleanups.push(async () => {
      await activeEngine.shutdown();
      await activeSupervisor.shutdown({ stopApps: true });
      await ingressManager.stop();
      await server.close();
      eventBus.removeAllListeners();
      dbContext.close();
      logger.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    // Bootstrap owner + API token.
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        email: 'owner@meow.local',
        displayName: 'Owner',
        password: 'StrongPassword!1234',
      },
    });
    assert.equal(setup.statusCode, 201);
    const cookie = Array.isArray(setup.headers['set-cookie'])
      ? setup.headers['set-cookie'][0]!
      : setup.headers['set-cookie']!;
    const tok = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { cookie, 'x-csrf-token': setup.json().csrfToken as string },
      payload: { label: 'accept-cli', expiresInDays: 1 },
    });
    const auth = { authorization: `Bearer ${tok.json().token as string}` };

    return {
      homeDir,
      paths,
      config,
      keyManager,
      dbContext,
      logger,
      logBuffer,
      eventBus,
      portAllocator,
      ingressManager,
      ingressPort,
      domainManager,
      syncIngressRoutes,
      server,
      auth,
      getSupervisor: () => activeSupervisor,
      setSupervisor: (s: ProcessSupervisor) => {
        activeSupervisor = s;
      },
      getEngine: () => activeEngine,
      setEngine: (e: DeploymentEngine) => {
        activeEngine = e;
      },
    };
  }

  it('Workflows A & L: unprivileged install, bin/meowdeploy-agent wrapper, permissions, honest capabilities, and safe uninstall', async () => {
    assert.notEqual(process.getuid?.(), 0, 'Acceptance suite must run as unprivileged user');

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wf-al-'));
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));

    // Build a minimal verified tarball representing a release.
    const relSrc = path.join(workDir, 'rel');
    fs.mkdirSync(relSrc, { recursive: true });
    fs.writeFileSync(
      path.join(relSrc, 'package.json'),
      JSON.stringify({ name: 'meowdeploy', version: '0.1.0' }),
    );
    const tarball = path.join(workDir, 'meowdeploy-0.1.0.tar.gz');
    const archived = await createSafeTarGzArchive(relSrc, tarball, workDir);

    const installHome = path.join(workDir, 'home');
    execFileSync('bash', [
      path.join(REPO_ROOT, 'scripts/install.sh'),
      '--home',
      installHome,
      '--tarball',
      tarball,
      '--sha256',
      archived.sha256,
      '--port',
      '4390',
      '--ingress-port',
      '8390',
      '--min-disk-mb',
      '1',
    ]);

    // All three wrapper scripts exist and are 0700.
    for (const binName of ['meowdeploy', 'meowdeploy-agent', 'meowdeploy-server']) {
      const binPath = path.join(installHome, 'bin', binName);
      assert.equal(fs.existsSync(binPath), true, `Missing ${binName}`);
      assert.equal(fs.statSync(binPath).mode & 0o777, 0o700);
    }
    assert.equal(fs.statSync(installHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(installHome, 'config/meowdeploy.env')).mode & 0o777, 0o600);
    assert.equal(
      fs.statSync(path.join(installHome, 'data/encryption/keyring.json')).mode & 0o777,
      0o600,
    );

    // Uninstall --keep-data removes binaries/releases but keeps data & config.
    execFileSync('bash', [
      path.join(REPO_ROOT, 'scripts/uninstall.sh'),
      '--home',
      installHome,
      '--keep-data',
    ]);
    assert.equal(fs.existsSync(path.join(installHome, 'bin')), false);
    assert.equal(fs.existsSync(path.join(installHome, 'releases')), false);
    assert.equal(fs.existsSync(path.join(installHome, 'config/meowdeploy.env')), true);
    assert.equal(fs.existsSync(path.join(installHome, 'data/encryption/keyring.json')), true);
  });

  it('Workflows B, C, E, F, G, H, I, J: static & Node deploy, failed build safety, rollback, crash recovery, platform restart adoption, custom domain & secret env isolation', async () => {
    const env = await bootFullPlatform(34100);
    const ingressBase = `http://127.0.0.1:${env.ingressPort}`;

    // Honest capabilities in /api/v1/health/details.
    const health = await env.server.app.inject({
      method: 'GET',
      url: '/api/v1/health/details',
      headers: env.auth,
    });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().capabilities.privilegedPorts, 'BLOCKED_BY_ADMIN_PERMISSIONS');
    assert.equal(health.json().capabilities.multiTenantIsolation, 'UNSUPPORTED');
    assert.equal(health.json().capabilities.backups, 'AVAILABLE');
    assert.equal(health.json().capabilities.deploymentEngine, 'AVAILABLE');
    assert.equal(health.json().capabilities.ingressProxy, 'AVAILABLE');

    const proj = env.dbContext.repos.projects.create({
      slug: 'accept',
      name: 'Accept',
      defaultEnvironment: 'production',
    });

    // ---- Workflow B: Static Vite-style app through real ingress ----
    const staticApp = env.dbContext.repos.applications.create({
      projectId: proj.id,
      slug: 'site',
      name: 'Static Site',
      type: 'static',
      buildCommand: 'npm run build',
      outputDirectory: 'dist',
    });
    const staticSrc = path.join(env.homeDir, 'temp', 'static-src');
    writeStaticSiteSource(staticSrc, 'Meow Static Live');
    env.dbContext.repos.domains.create({
      applicationId: staticApp.id,
      hostname: 'static.meow-accept.local',
      isPrimary: true,
    });

    const staticDep = await env.getEngine().triggerDeployment({
      applicationId: staticApp.id,
      localSourceDir: staticSrc,
    });
    await env.getEngine().waitForIdle(staticDep.deploymentId);
    assert.equal(
      env.dbContext.repos.deployments.findById(staticDep.deploymentId)?.state,
      'READY',
    );
    await env.syncIngressRoutes();

    const staticRes = await httpRequest(`${ingressBase}/`, {
      hostHeader: 'static.meow-accept.local',
    });
    assert.equal(staticRes.status, 200);
    assert.match(staticRes.body, /Meow Static Live/);
    assert.match(String(staticRes.headers['content-type'] ?? ''), /text\/html/);

    // SPA fallback works for nested client route.
    const spaRes = await httpRequest(`${ingressBase}/dashboard/settings`, {
      hostHeader: 'static.meow-accept.local',
    });
    assert.equal(spaRes.status, 200);
    assert.match(spaRes.body, /Meow Static Live/);

    // ---- Workflow C & I & J: Node.js app + custom domain + secret env var ----
    const nodeApp = env.dbContext.repos.applications.create({
      projectId: proj.id,
      slug: 'api',
      name: 'Node API',
      type: 'server',
      buildCommand: 'npm run build',
      startCommand: 'npm start',
      restartPolicy: 'always',
      maxRestarts: 5,
      healthCheck: { type: 'http', path: '/health', intervalMs: 1_000, timeoutMs: 2_000 },
    });
    const runtimeSecret = 'WF_J_SECRET_TOKEN_1122334455';
    const expectedHash = crypto
      .createHash('sha256')
      .update(runtimeSecret)
      .digest('hex')
      .slice(0, 12);
    env.dbContext.repos.environments.setVariable({
      applicationId: nodeApp.id,
      environment: 'production',
      key: 'RUNTIME_TOKEN',
      value: runtimeSecret,
      scope: 'runtime',
      isSecret: true,
    });
    env.dbContext.repos.domains.create({
      applicationId: nodeApp.id,
      hostname: 'api.meow-accept.local',
      isPrimary: true,
    });

    const nodeSrcV1 = path.join(env.homeDir, 'temp', 'node-v1');
    writeNodeAppSource(nodeSrcV1, 'v1', { leakSentinel: runtimeSecret });
    const depV1 = await env.getEngine().triggerDeployment({
      applicationId: nodeApp.id,
      localSourceDir: nodeSrcV1,
    });
    await env.getEngine().waitForIdle(depV1.deploymentId);
    assert.equal(env.dbContext.repos.deployments.findById(depV1.deploymentId)?.state, 'READY');
    await env.syncIngressRoutes();

    // Custom domain routes to exact app.
    const nodeRes1 = await httpRequest(`${ingressBase}/`, { hostHeader: 'api.meow-accept.local' });
    assert.equal(nodeRes1.status, 200);
    const body1 = JSON.parse(nodeRes1.body) as {
      version: string;
      pid: number;
      hasRuntimeToken: boolean;
      runtimeTokenHash: string;
    };
    assert.equal(body1.version, 'v1');
    assert.equal(body1.hasRuntimeToken, true);
    assert.equal(body1.runtimeTokenHash, expectedHash);

    // Unknown Host header does NOT leak another app.
    const strangerRes = await httpRequest(`${ingressBase}/`, {
      hostHeader: 'stranger.unknown.local',
    });
    assert.equal(strangerRes.status, 404);

    // Secret MUST NOT appear in env list API, runtime logs, build logs, or server log buffer.
    const envApi = await env.server.app.inject({
      method: 'GET',
      url: `/api/v1/apps/${nodeApp.id}/env`,
      headers: env.auth,
    });
    assert.equal(envApi.body.includes(runtimeSecret), false);
    const runtimeLogs = env.getSupervisor().getLogs(nodeApp.id, 100);
    assert.equal(JSON.stringify(runtimeLogs).includes(runtimeSecret), false);
    assert.equal(JSON.stringify(env.logBuffer.getAll()).includes(runtimeSecret), false);

    // ---- Workflow E: Failed build keeps healthy v1 live ----
    const nodeSrcFail = path.join(env.homeDir, 'temp', 'node-fail');
    writeNodeAppSource(nodeSrcFail, 'v2-broken', { failBuild: true });
    const depFail = await env.getEngine().triggerDeployment({
      applicationId: nodeApp.id,
      localSourceDir: nodeSrcFail,
    });
    await env.getEngine().waitForIdle(depFail.deploymentId);
    assert.equal(env.dbContext.repos.deployments.findById(depFail.deploymentId)?.state, 'FAILED');
    const buildLogs = env.dbContext.repos.buildLogs.list(depFail.deploymentId, { limit: 50 });
    assert.ok(buildLogs.some((l) => l.line.includes('Simulated build failure')));
    const stillV1 = await httpRequest(`${ingressBase}/`, { hostHeader: 'api.meow-accept.local' });
    assert.equal(stillV1.status, 200);
    assert.equal((JSON.parse(stillV1.body) as { version: string }).version, 'v1');

    // ---- Workflow F: Deploy healthy v2, then rollback to v1 without rebuild ----
    const nodeSrcV2 = path.join(env.homeDir, 'temp', 'node-v2');
    writeNodeAppSource(nodeSrcV2, 'v2');
    const depV2 = await env.getEngine().triggerDeployment({
      applicationId: nodeApp.id,
      localSourceDir: nodeSrcV2,
    });
    await env.getEngine().waitForIdle(depV2.deploymentId);
    assert.equal(env.dbContext.repos.deployments.findById(depV2.deploymentId)?.state, 'READY');
    await env.syncIngressRoutes();
    const resV2 = await httpRequest(`${ingressBase}/`, { hostHeader: 'api.meow-accept.local' });
    assert.equal((JSON.parse(resV2.body) as { version: string }).version, 'v2');

    const rbRes = await env.server.app.inject({
      method: 'POST',
      url: `/api/v1/deployments/${depV1.deploymentId}/rollback`,
      headers: env.auth,
    });
    assert.equal(rbRes.statusCode, 202);
    await env.getEngine().waitForIdle(rbRes.json().deploymentId as string);
    assert.equal(readCurrentReleaseId(getAppPaths(env.homeDir, nodeApp.id)), depV1.releaseId);
    await env.syncIngressRoutes();
    const resBackToV1 = await httpRequest(`${ingressBase}/`, {
      hostHeader: 'api.meow-accept.local',
    });
    assert.equal(resBackToV1.status, 200);
    assert.equal((JSON.parse(resBackToV1.body) as { version: string }).version, 'v1');

    // ---- Workflow G: Crash detection & automatic restart ----
    const beforeCrashPid = (JSON.parse(resBackToV1.body) as { pid: number }).pid;
    process.kill(beforeCrashPid, 'SIGKILL');

    const recovered = await waitFor(async () => {
      try {
        const r = await httpRequest(`${ingressBase}/`, { hostHeader: 'api.meow-accept.local' });
        if (r.status !== 200) return false;
        const payload = JSON.parse(r.body) as { pid: number; version: string };
        return payload.pid !== beforeCrashPid && payload.version === 'v1' ? payload : false;
      } catch {
        return false;
      }
    }, 10_000);
    assert.notEqual(recovered.pid, beforeCrashPid);

    // ---- Workflow H: Platform restart adopts running process without duplicating ----
    await env.getEngine().shutdown();
    await env.getSupervisor().shutdown({ stopApps: false });

    const newSupervisor = new ProcessSupervisor({
      processesRepo: env.dbContext.repos.processes,
      portAllocator: env.portAllocator,
      logger: env.logger,
      eventBus: env.eventBus,
      defaultGracefulTimeoutMs: 1_500,
    });
    env.setSupervisor(newSupervisor);
    const recovery = await newSupervisor.recover();
    assert.ok(recovery.adopted.some((r) => r.appId === nodeApp.id));

    const newEngine = new DeploymentEngine({
      homeDir: env.homeDir,
      dbContext: env.dbContext,
      eventBus: env.eventBus,
      logger: env.logger,
      supervisor: createInProcessSupervisorAdapter(newSupervisor),
      onReleasePromoted: () => env.syncIngressRoutes(),
    });
    env.setEngine(newEngine);
    newEngine.recoverAbandonedDeployments();

    const afterAdopt = await httpRequest(`${ingressBase}/`, {
      hostHeader: 'api.meow-accept.local',
    });
    assert.equal(afterAdopt.status, 200);
    assert.equal((JSON.parse(afterAdopt.body) as { pid: number }).pid, recovered.pid);
  });

  it('Workflows D & K: signed push-to-deploy webhook dedupe + full DB/volume/full backup & restore', async () => {
    const env = await bootFullPlatform(34200);

    // ---- Workflow D: Signed GitHub push webhook triggers real deployment ----
    const proj = await env.server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: env.auth,
      payload: { slug: 'hooks', name: 'Hooks', defaultEnvironment: 'production' },
    });
    const appRes = await env.server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: env.auth,
      payload: {
        projectId: proj.json().project.id,
        slug: 'hookapp',
        name: 'Hook App',
        type: 'static',
      },
    });
    const appId = appRes.json().application.id as string;
    const webhookSecret = 'wf-d-hmac-secret-987654';
    const repo = env.dbContext.repos.repositories.upsert({
      applicationId: appId,
      provider: 'github',
      remoteUrl: 'https://github.com/acme/hookapp.git',
      owner: 'acme',
      name: 'hookapp',
      defaultBranch: 'main',
      autoDeploy: true,
      webhookSecret,
    });

    const pushPayload = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      repository: {
        id: 4242,
        full_name: 'acme/hookapp',
        clone_url: 'https://github.com/acme/hookapp.git',
        default_branch: 'main',
      },
      head_commit: {
        id: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        message: 'feat: push to deploy',
        author: { name: 'Tester' },
      },
    });
    const sig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(pushPayload).digest('hex')}`;

    const hookRes = await env.server.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/github/${repo.webhookToken}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'wf-d-delivery-001',
        'x-hub-signature-256': sig,
      },
      payload: pushPayload,
    });
    assert.equal(hookRes.statusCode, 202);
    assert.ok(hookRes.json().deploymentId);

    // Replaying exact same delivery ID is safely deduplicated.
    const replayRes = await env.server.app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/github/${repo.webhookToken}`,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'wf-d-delivery-001',
        'x-hub-signature-256': sig,
      },
      payload: pushPayload,
    });
    assert.equal(replayRes.statusCode, 200);
    assert.equal(replayRes.json().status, 'duplicate');

    // ---- Workflow K: DB, volume, and full backup + restore ----
    const appPaths = ensureAppDirectories(env.homeDir, appId);
    fs.writeFileSync(path.join(appPaths.shared, 'data.json'), '{"ok":true,"v":1}');

    const dbBkp = await env.server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: env.auth,
      payload: { kind: 'database', notes: 'wf-k-db' },
    });
    assert.equal(dbBkp.statusCode, 201);

    const volBkp = await env.server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: env.auth,
      payload: { kind: 'volume', applicationId: appId, notes: 'wf-k-vol' },
    });
    assert.equal(volBkp.statusCode, 201);
    const volBackupId = volBkp.json().backup.id as string;

    // Corrupt live volume and restore online.
    fs.writeFileSync(path.join(appPaths.shared, 'data.json'), '{"corrupted":true}');
    const volRestore = await env.server.app.inject({
      method: 'POST',
      url: `/api/v1/backups/${volBackupId}/restore`,
      headers: env.auth,
      payload: { confirm: true, createSafetyBackup: true },
    });
    assert.equal(volRestore.statusCode, 200);
    assert.equal(
      fs.readFileSync(path.join(appPaths.shared, 'data.json'), 'utf8'),
      '{"ok":true,"v":1}',
    );

    // Full backup bundle & offline restore into a fresh home directory.
    const fullBkp = await env.server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: env.auth,
      payload: { kind: 'full', notes: 'wf-k-full' },
    });
    assert.equal(fullBkp.statusCode, 201);
    const fullBackupId = fullBkp.json().backup.id as string;

    const restoreHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wf-k-restore-'));
    cleanups.push(() => fs.rmSync(restoreHome, { recursive: true, force: true }));
    const backupService = new BackupService({
      homeDir: env.homeDir,
      dbContext: env.dbContext,
    });
    const offline = await backupService.restoreFullBackupOffline({
      backupId: fullBackupId,
      targetHomeDir: restoreHome,
    });
    assert.equal(offline.databaseRestored, true);
    assert.equal(offline.volumesRestored, 1);
    assert.equal(
      fs.readFileSync(path.join(restoreHome, 'apps', appId, 'shared', 'data.json'), 'utf8'),
      '{"ok":true,"v":1}',
    );
    assert.equal(
      fs.existsSync(path.join(restoreHome, 'data', 'encryption', 'keyring.json')),
      false,
    );
  });
});
