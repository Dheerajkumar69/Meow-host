import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext, type DatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ConflictError,
  ensurePlatformDirectories,
  HealthCheckConfigSchema,
  TypedEventBus,
  ValidationError,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { AgentClient } from '../agent-client.js';
import { AgentServer } from '../agent-server.js';
import { RestartTracker } from '../backoff.js';
import { HealthMonitor, runHealthCheck } from '../health-check.js';
import { getAgentTokenPath, loadOrCreateAgentToken } from '../ipc.js';
import { PortAllocator } from '../port-allocator.js';
import {
  isSameProcess,
  parseProcStat,
  readProcessIdentity,
  terminateVerifiedProcess,
} from '../process-identity.js';
import { detectStartupPersistence, renderSystemdUserUnit } from '../startup.js';
import { ProcessSupervisor } from '../supervisor.js';

interface TestEnv {
  homeDir: string;
  dbContext: DatabaseContext;
  appId: string;
  cleanup(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createTestEnv(): Promise<TestEnv> {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowdeploy-pm-'));
  const paths = ensurePlatformDirectories(homeDir);
  const dbContext = await createDatabaseContext({
    dbPath: paths.databaseFile,
    keyManager: new StaticKeyManager(),
    backupDir: paths.databaseBackups,
    backupBaseDir: paths.root,
  });
  const project = dbContext.repos.projects.create({ slug: 'pm-proj', name: 'PM Project' });
  const app = dbContext.repos.applications.create({
    projectId: project.id,
    slug: 'pm-app',
    name: 'PM App',
  });

  const env: TestEnv = {
    homeDir,
    dbContext,
    appId: app.id,
    async cleanup() {
      dbContext.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    },
  };
  return env;
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('@meowdeploy/process-manager — identity & ports', () => {
  it('parses /proc/<pid>/stat safely including spaces/parens in comm and zombies', () => {
    const tricky =
      '12345 (my (weird) proc) S 1 12345 12345 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 100 18446744073709551615';
    const parsed = parseProcStat(tricky);
    assert.ok(parsed);
    assert.equal(parsed.pid, 12345);
    assert.equal(parsed.comm, 'my (weird) proc');
    assert.equal(parsed.state, 'S');
    assert.equal(parsed.startTimeTicks, '987654');
    assert.equal(parsed.isZombie, false);

    const zombie =
      '42 (defunct) Z 1 42 42 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 111111 0 0';
    const parsedZ = parseProcStat(zombie);
    assert.ok(parsedZ);
    assert.equal(parsedZ.isZombie, true);
    assert.equal(parseProcStat('not valid stat'), null);
  });

  it('verifies own process identity and refuses to signal a mismatched PID (PID reuse guard)', async () => {
    const selfId = readProcessIdentity(process.pid);
    assert.ok(selfId);

    const match = isSameProcess({ pid: process.pid, startTime: selfId.startTimeTicks });
    assert.equal(match.alive, true);
    assert.equal(match.identityMatch, true);

    const mismatch = isSameProcess({ pid: process.pid, startTime: '1' });
    assert.equal(mismatch.alive, true);
    assert.equal(mismatch.identityMatch, false);

    const termResult = await terminateVerifiedProcess({
      pid: process.pid,
      startTime: '1',
      gracefulTimeoutMs: 200,
    });
    assert.equal(termResult.identityMismatch, true);
    assert.equal(termResult.terminated, false);
  });

  it('allocates unique loopback ports, skips busy OS ports, handles races, and reconciles orphans', async () => {
    const env = await createTestEnv();
    cleanups.push(() => env.cleanup());

    // Bind port 31200 externally so allocator must skip it.
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen({ host: '127.0.0.1', port: 31200 }, resolve));
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));

    assert.throws(
      () =>
        new PortAllocator({
          portsRepo: env.dbContext.repos.ports,
          rangeStart: 80,
          rangeEnd: 1200,
        }),
      ValidationError,
    );

    const allocator = new PortAllocator({
      portsRepo: env.dbContext.repos.ports,
      rangeStart: 31200,
      rangeEnd: 31210,
    });

    await assert.rejects(
      () => allocator.allocate({ purpose: 'app', preferredPort: 443 }),
      ValidationError,
    );

    const [a1, a2, a3] = await Promise.all([
      allocator.allocate({ applicationId: env.appId, purpose: 'app' }),
      allocator.allocate({ applicationId: env.appId, purpose: 'app' }),
      allocator.allocate({ applicationId: env.appId, purpose: 'app' }),
    ]);

    const ports = [a1.port, a2.port, a3.port];
    assert.equal(ports.includes(31200), false);
    assert.equal(new Set(ports).size, 3);
    assert.equal(a1.host, '127.0.0.1');

    const released = allocator.reconcileOrphanedPorts(new Set([a1.port]));
    assert.equal(released, 2);
    assert.equal(env.dbContext.repos.ports.listAllocated().length, 1);
  });
});

describe('@meowdeploy/process-manager — health checks & backoff', () => {
  it('runs real HTTP, TCP, process, and command health checks plus HealthMonitor thresholds', async () => {
    let statusCode = 503;
    const srv = http.createServer((_req, res) => {
      res.writeHead(statusCode, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => srv.listen({ host: '127.0.0.1', port: 0 }, resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as net.AddressInfo).port;

    const httpCfg = HealthCheckConfigSchema.parse({ type: 'http', path: '/health', timeoutMs: 2_000 });
    const badHttp = await runHealthCheck(httpCfg, { host: '127.0.0.1', port });
    assert.equal(badHttp.healthy, false);
    assert.equal(badHttp.statusCode, 503);

    statusCode = 200;
    const goodHttp = await runHealthCheck(httpCfg, { host: '127.0.0.1', port });
    assert.equal(goodHttp.healthy, true);
    assert.equal(goodHttp.statusCode, 200);

    const tcpCfg = HealthCheckConfigSchema.parse({ type: 'tcp', timeoutMs: 2_000 });
    const goodTcp = await runHealthCheck(tcpCfg, { host: '127.0.0.1', port });
    assert.equal(goodTcp.healthy, true);

    const selfId = readProcessIdentity(process.pid)!;
    const procCfg = HealthCheckConfigSchema.parse({ type: 'process' });
    assert.equal(
      (await runHealthCheck(procCfg, { pid: process.pid, processStartTime: selfId.startTimeTicks })).healthy,
      true,
    );
    assert.equal(
      (await runHealthCheck(procCfg, { pid: process.pid, processStartTime: '99' })).healthy,
      false,
    );

    const cmdCfg = HealthCheckConfigSchema.parse({ type: 'command', timeoutMs: 1_000 });
    assert.equal(
      (await runHealthCheck(cmdCfg, { command: [process.execPath, '-e', 'process.exit(0)'] })).healthy,
      true,
    );
    assert.equal(
      (await runHealthCheck(cmdCfg, { command: [process.execPath, '-e', 'process.exit(2)'] })).healthy,
      false,
    );
    assert.equal(
      (await runHealthCheck(cmdCfg, { command: [process.execPath, '-e', 'setTimeout(()=>{}, 5000)'] })).healthy,
      false,
    );

    // HealthMonitor grace period and thresholds.
    statusCode = 503;
    const transitions: boolean[] = [];
    const monitor = new HealthMonitor({
      config: HealthCheckConfigSchema.parse({
        type: 'http',
        path: '/health',
        intervalMs: 10_000,
        successThreshold: 2,
        failureThreshold: 2,
        startupGracePeriodMs: 60_000,
      }),
      getTarget: () => ({ host: '127.0.0.1', port }),
      onTransition: (healthy) => transitions.push(healthy),
    });
    // Manually drive ticks to test threshold logic deterministically.
    (monitor as unknown as { running: boolean }).running = true;
    await monitor.tick();
    assert.equal(monitor.healthy, null); // Suppressed by grace period.
    statusCode = 200;
    await monitor.tick();
    assert.equal(monitor.healthy, null); // Only 1 of 2 successes.
    await monitor.tick();
    assert.equal(monitor.healthy, true);
    statusCode = 503;
    await monitor.tick();
    assert.equal(monitor.healthy, true); // Only 1 of 2 failures.
    await monitor.tick();
    assert.equal(monitor.healthy, false);
    assert.deepEqual(transitions, [true, false]);
    monitor.stop();
  });

  it('computes exponential backoff, respects maxRestarts, policies, and stable uptime reset', () => {
    const tracker = new RestartTracker({
      policy: 'on_failure',
      maxRestarts: 3,
      baseDelayMs: 100,
      maxDelayMs: 350,
      stableUptimeMs: 5_000,
      jitterRatio: 0,
      random: () => 0,
    });
    tracker.markStarted(0);
    assert.deepEqual(tracker.recordExit(0, 100), { shouldRestart: false, reason: 'clean_exit' });
    assert.deepEqual(tracker.recordExit(1, 200), { shouldRestart: true, attempt: 1, delayMs: 100 });
    assert.deepEqual(tracker.recordExit(1, 300), { shouldRestart: true, attempt: 2, delayMs: 200 });
    assert.deepEqual(tracker.recordExit(1, 400), { shouldRestart: true, attempt: 3, delayMs: 350 });
    assert.deepEqual(tracker.recordExit(1, 500), { shouldRestart: false, reason: 'limit_exceeded' });

    // Stable uptime resets failure counter.
    tracker.markStarted(1_000);
    assert.deepEqual(tracker.recordExit(1, 7_000), { shouldRestart: true, attempt: 1, delayMs: 100 });

    const never = new RestartTracker({ policy: 'never', maxRestarts: 5 });
    assert.deepEqual(never.recordExit(1), { shouldRestart: false, reason: 'policy_never' });
  });
});

describe('@meowdeploy/process-manager — supervisor, recovery & Unix IPC', () => {
  it('manages real app lifecycle, isolates env, redacts 0600 logs, force-kills, and auto-restarts', async () => {
    const env = await createTestEnv();
    const prevMaster = process.env.MEOWDEPLOY_MASTER_KEY;
    process.env.MEOWDEPLOY_MASTER_KEY = 'SHOULD_NOT_LEAK_TO_CHILD_APP';
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const logger = createLogger({ buffer: new BoundedLogBuffer(200) });
    const allocator = new PortAllocator({
      portsRepo: env.dbContext.repos.ports,
      rangeStart: 31300,
      rangeEnd: 31320,
    });
    const supervisor = new ProcessSupervisor({
      processesRepo: env.dbContext.repos.processes,
      portAllocator: allocator,
      logger,
      eventBus,
    });
    cleanups.push(async () => {
      await supervisor.shutdown({ stopApps: true });
      if (prevMaster === undefined) delete process.env.MEOWDEPLOY_MASTER_KEY;
      else process.env.MEOWDEPLOY_MASTER_KEY = prevMaster;
      await env.cleanup();
    });

    const appScript = path.join(env.homeDir, 'server.mjs');
    fs.writeFileSync(
      appScript,
      `import http from 'node:http';
const port = Number(process.env.PORT);
const host = process.env.HOST || '127.0.0.1';
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, leaked: Boolean(process.env.MEOWDEPLOY_MASTER_KEY), appEnv: process.env.APP_TOKEN }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, host, () => {
  console.log('READY port=' + port + ' secret=' + process.env.APP_SECRET);
});
`,
    );

    const logFilePath = path.join(env.homeDir, 'logs', 'pm-app.log');
    const started = await supervisor.start({
      appId: env.appId,
      command: [process.execPath, appScript],
      cwd: env.homeDir,
      allocatePort: true,
      env: { APP_TOKEN: 'hello-world', APP_SECRET: 'SUPER_APP_SECRET_42' },
      secretValues: ['SUPER_APP_SECRET_42'],
      logFilePath,
      healthCheck: { type: 'http', path: '/health', intervalMs: 1_000, timeoutMs: 2_000 },
    });

    assert.ok(started.pid);
    assert.ok(started.internalPort);
    assert.equal(started.host, '127.0.0.1');

    // Duplicate start rejected.
    await assert.rejects(
      () =>
        supervisor.start({
          appId: env.appId,
          command: [process.execPath, appScript],
          cwd: env.homeDir,
        }),
      ConflictError,
    );

    const httpResp = await waitFor(async () => {
      try {
        return await httpGet(`http://127.0.0.1:${started.internalPort}/health`);
      } catch {
        return null;
      }
    });
    assert.equal(httpResp.status, 200);
    const parsed = JSON.parse(httpResp.body) as { ok: boolean; leaked: boolean; appEnv: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.leaked, false);
    assert.equal(parsed.appEnv, 'hello-world');

    await waitFor(() => supervisor.getLogs(env.appId).length > 0);
    const logsText = JSON.stringify(supervisor.getLogs(env.appId));
    assert.equal(logsText.includes('SUPER_APP_SECRET_42'), false);
    assert.equal(fs.statSync(logFilePath).mode & 0o777, 0o600);

    // Graceful stop releases port.
    const stopped = await supervisor.stop(env.appId);
    assert.equal(stopped.status, 'stopped');
    assert.equal(env.dbContext.repos.ports.listAllocated().length, 0);

    // Force-kill escalation for a process that ignores SIGTERM.
    const stubbornApp = env.dbContext.repos.applications.create({
      projectId: env.dbContext.repos.projects.list().items[0]!.id,
      slug: 'stubborn',
      name: 'Stubborn',
    });
    const stubborn = await supervisor.start({
      appId: stubbornApp.id,
      command: [
        process.execPath,
        '-e',
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
      ],
      cwd: env.homeDir,
      healthCheck: { type: 'process', intervalMs: 5_000 },
    });
    assert.ok(stubborn.pid);
    const killed = await supervisor.stop(stubbornApp.id, { gracefulTimeoutMs: 150 });
    assert.equal(killed.status, 'stopped');
    assert.equal(
      isSameProcess({ pid: stubborn.pid!, startTime: stubborn.processStartTime! }).alive,
      false,
    );

    // Auto-restart with backoff and maxRestarts cap.
    const crashApp = env.dbContext.repos.applications.create({
      projectId: env.dbContext.repos.projects.list().items[0]!.id,
      slug: 'crasher',
      name: 'Crasher',
    });
    await supervisor.start({
      appId: crashApp.id,
      command: [process.execPath, '-e', 'process.exit(1)'],
      cwd: env.homeDir,
      restartPolicy: 'on_failure',
      maxRestarts: 2,
      backoffBaseDelayMs: 60,
      backoffMaxDelayMs: 120,
      healthCheck: { type: 'process', intervalMs: 5_000 },
    });
    await waitFor(() => {
      const st = supervisor.getStatus(crashApp.id);
      return st && st.status === 'crashed' && st.restartCount >= 2;
    }, 5_000);
  });

  it('recovers live processes without duplication and marks stale/reused PIDs safely', async () => {
    const env = await createTestEnv();
    const logger = createLogger({ buffer: new BoundedLogBuffer(200) });
    const allocator = new PortAllocator({
      portsRepo: env.dbContext.repos.ports,
      rangeStart: 31340,
      rangeEnd: 31360,
    });

    const sup1 = new ProcessSupervisor({
      processesRepo: env.dbContext.repos.processes,
      portAllocator: allocator,
      logger,
    });

    const script = path.join(env.homeDir, 'keepalive.mjs');
    fs.writeFileSync(
      script,
      `import http from 'node:http';
http.createServer((_req, res) => { res.writeHead(200); res.end('alive'); }).listen(Number(process.env.PORT), '127.0.0.1');
`,
    );

    const started = await sup1.start({
      appId: env.appId,
      command: [process.execPath, script],
      cwd: env.homeDir,
      allocatePort: true,
      healthCheck: { type: 'tcp', intervalMs: 1_000 },
    });
    assert.ok(started.pid && started.internalPort);
    await waitFor(async () => {
      try {
        return await httpGet(`http://127.0.0.1:${started.internalPort}/`);
      } catch {
        return null;
      }
    });

    // Simulate supervisor restart leaving the app alive.
    await sup1.shutdown({ stopApps: false });

    // Seed a dead stale record, a PID-reused record (pointing to our own PID with wrong startTime),
    // and an orphaned port allocation.
    const projId = env.dbContext.repos.projects.list().items[0]!.id;
    const staleApp = env.dbContext.repos.applications.create({
      projectId: projId,
      slug: 'stale',
      name: 'Stale',
    });
    const reusedApp = env.dbContext.repos.applications.create({
      projectId: projId,
      slug: 'reused',
      name: 'Reused',
    });
    env.dbContext.repos.processes.create({
      applicationId: staleApp.id,
      pid: 9999999,
      processStartTime: '12345',
      command: '["node"]',
      status: 'running',
    });
    env.dbContext.repos.processes.create({
      applicationId: reusedApp.id,
      pid: process.pid,
      processStartTime: '1', // Mismatch!
      command: '["node"]',
      status: 'running',
    });
    env.dbContext.repos.ports.allocateSpecific({
      port: 31359,
      applicationId: staleApp.id,
      purpose: 'app',
    });

    const sup2 = new ProcessSupervisor({
      processesRepo: env.dbContext.repos.processes,
      portAllocator: allocator,
      logger,
    });
    cleanups.push(async () => {
      await sup2.shutdown({ stopApps: true });
      await env.cleanup();
    });

    const report = await sup2.recover();
    assert.equal(report.adopted.length, 1);
    assert.equal(report.adopted[0]!.appId, env.appId);
    assert.equal(report.adopted[0]!.pid, started.pid);
    assert.equal(report.staleMarked.length, 2);
    assert.equal(report.portsReleased, 1);

    const adoptedStatus = sup2.getStatus(env.appId)!;
    assert.equal(adoptedStatus.adopted, true);
    assert.equal(adoptedStatus.pid, started.pid);
  });

  it('runs AgentServer & AgentClient over 0600 Unix socket with token auth and stale-socket recovery', async () => {
    const env = await createTestEnv();
    const logger = createLogger({ buffer: new BoundedLogBuffer(200) });
    const socketPath = path.join(env.homeDir, 'agent', 'supervisor.sock');
    const tokenPath = getAgentTokenPath(path.join(env.homeDir, 'agent'));
    const token = loadOrCreateAgentToken(tokenPath);
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);

    // Pre-create a stale socket file to verify automatic cleanup.
    fs.writeFileSync(socketPath, 'stale');

    const allocator = new PortAllocator({
      portsRepo: env.dbContext.repos.ports,
      rangeStart: 31370,
      rangeEnd: 31385,
    });
    const supervisor = new ProcessSupervisor({
      processesRepo: env.dbContext.repos.processes,
      portAllocator: allocator,
      logger,
    });
    const agent = new AgentServer({ socketPath, token, supervisor, logger });
    await agent.listen();
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);

    cleanups.push(async () => {
      await agent.close();
      await supervisor.shutdown({ stopApps: true });
      await env.cleanup();
    });

    // Duplicate agent on active socket must fail closed.
    const dupAgent = new AgentServer({ socketPath, token, supervisor, logger });
    await assert.rejects(() => dupAgent.listen(), ConflictError);

    // Invalid token rejected.
    const badClient = new AgentClient({ socketPath, token: 'wrong-token-value-123456' });
    await assert.rejects(() => badClient.ping(), /Invalid supervisor IPC token/);

    const client = new AgentClient({ socketPath, token });
    const ping = await client.ping();
    assert.equal(ping.ok, true);
    assert.equal(ping.pid, process.pid);

    const started = await client.startProcess({
      appId: env.appId,
      command: [process.execPath, '-e', 'console.log("ipc-hello"); setInterval(()=>{}, 1000);'],
      cwd: env.homeDir,
      healthCheck: { type: 'process', intervalMs: 5_000 },
    });
    assert.equal(started.status, 'running');

    const list = await client.listProcesses();
    assert.equal(list.length, 1);

    const logs = await waitFor(async () => {
      const items = await client.getProcessLogs(env.appId);
      return items.some((l) => l.message.includes('ipc-hello')) ? items : null;
    });
    assert.ok(logs.some((l) => l.message.includes('ipc-hello')));

    const stopped = await client.stopProcess(env.appId);
    assert.equal(stopped.status, 'stopped');
  });
});

describe('@meowdeploy/process-manager — startup persistence detector', () => {
  it('runs real read-only host probe and handles synthetic persistence scenarios honestly', async () => {
    const live = await detectStartupPersistence();
    assert.ok(['systemd_user', 'provider_startup', 'crontab', 'manual'].includes(live.recommendedMode));
    assert.equal(live.canSurviveDashboardRestart, true);
    assert.equal(live.adapters.length, 4);

    // systemd --user + Linger=yes
    const withLinger = await detectStartupPersistence({
      probe: async (cmd) => {
        if (cmd === 'systemctl') return { ok: true, stdout: 'PATH=/usr/bin', stderr: '' };
        if (cmd === 'loginctl') return { ok: true, stdout: 'yes', stderr: '' };
        return { ok: false, stdout: '', stderr: '', errorCode: 'ENOENT' };
      },
      checkWritable: () => true,
      env: {},
      username: 'alice',
    });
    assert.equal(withLinger.recommendedMode, 'systemd_user');
    assert.equal(withLinger.canRecoverAfterReboot, true);

    // systemd --user + Linger=no -> blocked by admin permissions, honest fallback to manual.
    const noLinger = await detectStartupPersistence({
      probe: async (cmd) => {
        if (cmd === 'systemctl') return { ok: true, stdout: 'PATH=/usr/bin', stderr: '' };
        if (cmd === 'loginctl') return { ok: true, stdout: 'no', stderr: '' };
        return { ok: false, stdout: '', stderr: '', errorCode: 'ENOENT' };
      },
      checkWritable: () => true,
      env: {},
      username: 'alice',
    });
    assert.equal(noLinger.recommendedMode, 'manual');
    assert.equal(noLinger.canRecoverAfterReboot, false);
    assert.equal(noLinger.adapters[0]!.status, 'BLOCKED_BY_ADMIN_PERMISSIONS');
    assert.match(noLinger.adapters[0]!.adminInstructions ?? '', /loginctl enable-linger alice/);

    // crontab available ("no crontab for alice" counts as installed & permitted).
    const withCron = await detectStartupPersistence({
      probe: async (cmd) => {
        if (cmd === 'crontab') return { ok: false, stdout: '', stderr: 'no crontab for alice' };
        return { ok: false, stdout: '', stderr: '', errorCode: 'ENOENT' };
      },
      checkWritable: () => false,
      env: {},
      username: 'alice',
    });
    assert.equal(withCron.recommendedMode, 'crontab');
    assert.equal(withCron.canRecoverAfterReboot, true);

    // Unit renderer escapes spaces and rejects newlines.
    const unit = renderSystemdUserUnit({
      description: 'MeowDeploy Agent',
      execStart: ['/usr/bin/node', '/home/alice/my dir/agent-main.js'],
      workingDirectory: '/home/alice',
      environment: { MEOWDEPLOY_HOME: '/home/alice/.local/share/meowdeploy' },
    });
    assert.match(unit, /ExecStart=\/usr\/bin\/node "\/home\/alice\/my dir\/agent-main\.js"/);
    assert.match(unit, /NoNewPrivileges=true/);
    assert.throws(() =>
      renderSystemdUserUnit({
        description: 'bad\ninjection',
        execStart: ['/usr/bin/node'],
        workingDirectory: '/tmp',
      }),
    );
  });

  it('runs a candidate slot alongside the live app and promotes with zero PID restart', async () => {
    const env = await createTestEnv();
    const logger = createLogger({ buffer: new BoundedLogBuffer(200) });
    const allocator = new PortAllocator({
      portsRepo: env.dbContext.repos.ports,
      rangeStart: 31370,
      rangeEnd: 31390,
    });
    const sup = new ProcessSupervisor({
      processesRepo: env.dbContext.repos.processes,
      portAllocator: allocator,
      logger,
    });

    const srvScript = path.join(env.homeDir, 'ver.mjs');
    fs.writeFileSync(
      srvScript,
      `import http from 'node:http';
http.createServer((_req, res) => { res.writeHead(200); res.end(process.env.VER); }).listen(Number(process.env.PORT), '127.0.0.1');
`,
    );

    const dep1 = env.dbContext.repos.deployments.create({
      applicationId: env.appId,
      sourceType: 'git',
    });
    const dep2 = env.dbContext.repos.deployments.create({
      applicationId: env.appId,
      sourceType: 'git',
    });

    const v1 = await sup.start({
      appId: env.appId,
      deploymentId: dep1.id,
      command: [process.execPath, srvScript],
      cwd: env.homeDir,
      env: { VER: 'v1' },
      allocatePort: true,
      portPurpose: 'app',
      healthCheck: { type: 'tcp', intervalMs: 5_000 },
    });
    const candidateKey = `candidate:${dep2.releaseId}`;
    const v2 = await sup.start({
      appId: env.appId,
      processKey: candidateKey,
      deploymentId: dep2.id,
      command: [process.execPath, srvScript],
      cwd: env.homeDir,
      env: { VER: 'v2' },
      allocatePort: true,
      portPurpose: 'candidate',
      restartPolicy: 'never',
      healthCheck: { type: 'tcp', intervalMs: 5_000 },
    });

    assert.notEqual(v1.internalPort, v2.internalPort);
    assert.notEqual(v1.pid, v2.pid);

    const promoted = await sup.promoteCandidate(env.appId, candidateKey, {
      restartPolicy: 'on_failure',
      gracefulTimeoutMs: 1_000,
    });

    // Zero restart: promoted active PID equals candidate PID!
    assert.equal(promoted.active.pid, v2.pid);
    assert.equal(promoted.active.processKey, env.appId);
    assert.equal(promoted.previousStopped?.pid, v1.pid);
    assert.equal(promoted.previousStopped?.status, 'stopped');
    assert.equal(sup.getStatus(candidateKey), null);
    assert.equal(env.dbContext.repos.ports.findActiveByPort(v1.internalPort!), null);
    assert.equal(env.dbContext.repos.ports.findActiveByPort(v2.internalPort!)?.purpose, 'app');

    await sup.stop(env.appId, { gracefulTimeoutMs: 1_000 });
  });
});
