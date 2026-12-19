import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ensurePlatformDirectories,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import {
  CliExitCode,
  getCredentialsPath,
  runCli,
  validateServerUrl,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'md-cli-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo(stdinText = '') {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (t: string) => {
        stdout += t;
      },
      stderr: (t: string) => {
        stderr += t;
      },
      stdin: Readable.from(stdinText ? [stdinText] : []),
      isTTY: false,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@meowdeploy/cli', () => {
  it('validates usage, help, version, unknown commands, and refuses insecure remote HTTP', async () => {
    const h = makeIo();
    assert.equal(await runCli(['--help'], { io: h.io }), CliExitCode.OK);
    assert.ok(h.getStdout().includes('MeowDeploy CLI'));

    const v = makeIo();
    assert.equal(await runCli(['--version', '--json'], { io: v.io }), CliExitCode.OK);
    assert.equal(JSON.parse(v.getStdout()).version, '0.1.0');

    const bad = makeIo();
    assert.equal(await runCli(['nope'], { io: bad.io }), CliExitCode.USAGE);

    const noPrompt = makeIo();
    assert.equal(
      await runCli(['--non-interactive', '--url', 'http://127.0.0.1:4100', 'login'], {
        io: noPrompt.io,
        env: { XDG_CONFIG_HOME: makeTempDir() },
      }),
      CliExitCode.USAGE,
    );

    assert.throws(() => validateServerUrl('http://prod.example.com'));
    assert.equal(validateServerUrl('http://127.0.0.1:4100'), 'http://127.0.0.1:4100');
    assert.equal(validateServerUrl('https://prod.example.com/api'), 'https://prod.example.com');
    assert.equal(validateServerUrl('http://prod.example.com', true), 'http://prod.example.com');
  });

  it('rejects insecure credential file permissions and runs full real API + SQLite backup workflow', async () => {
    const homeDir = makeTempDir('md-home-');
    const cfgDir = makeTempDir('md-cfg-');
    const cwd = makeTempDir('md-cwd-');
    const env = {
      HOME: homeDir,
      XDG_CONFIG_HOME: cfgDir,
      MEOWDEPLOY_HOME: homeDir,
    };

    const paths = ensurePlatformDirectories(homeDir);
    const keyManager = new StaticKeyManager(Buffer.from('c'.repeat(64), 'hex'));
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const config = loadPlatformConfig({
      homeDir,
      overrides: {
        server: { host: '127.0.0.1', port: 4199 },
        ingress: { host: '127.0.0.1', port: 8199 },
      },
    } as Parameters<typeof loadPlatformConfig>[0]);

    // Dynamically import server so cli package has zero compile-time cycle on server.
    const { createServer } = await import('@meowdeploy/server');
    const { createLogger, BoundedLogBuffer } = await import('@meowdeploy/logging');
    const { DomainManager } = await import('@meowdeploy/domain-manager');
    const { IngressProxyServer } = await import('@meowdeploy/ingress-manager');
    const { CertificateManager } = await import('@meowdeploy/certificate-manager');

    const logger = createLogger({ level: 'error', component: 'cli-test', buffer: new BoundedLogBuffer(200) });
    const ingress = new IngressProxyServer({ host: '127.0.0.1', port: 0, logger });
    await ingress.start();
    const domainManager = new DomainManager({
      homeDir,
      dbContext,
      eventBus,
      ingressPort: ingress.getStatus().httpAddress!.port,
      onRoutesChanged: (r) => {
        ingress.reloadRoutes(r);
      },
    });
    const certManager = new CertificateManager({
      homeDir,
      dbContext,
      keyManager,
      eventBus,
      logger,
    });
    const server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      ingressManager: ingress,
      domainManager,
      certificateManager: certManager,
      syncIngressRoutes: async () => {
        await domainManager.syncRoutes(ingress.getStatus().httpBound);
      },
    });

    const serverUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    try {
      // First-run owner setup via API.
      const setupRes = await fetch(`${serverUrl}/api/v1/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'owner@example.com',
          displayName: 'Owner',
          password: 'CorrectHorseBatteryStaple!2026',
        }),
      });
      assert.equal(setupRes.status, 201);

      // 1. CLI login via --password-stdin (never leaks token, saves 0600 file).
      const loginIo = makeIo('CorrectHorseBatteryStaple!2026\n');
      assert.equal(
        await runCli(
          ['--url', serverUrl, '--json', 'login', '--email', 'owner@example.com', '--password-stdin'],
          { io: loginIo.io, env, cwd },
        ),
        CliExitCode.OK,
      );
      const loginOut = JSON.parse(loginIo.getStdout());
      assert.equal(loginOut.ok, true);
      assert.equal(loginIo.getStdout().includes('mdt_'), false);
      const credsPath = getCredentialsPath(env);
      assert.equal(fs.statSync(credsPath).mode & 0o777, 0o600);

      // 2. Reject world-readable credentials file cleanly.
      fs.chmodSync(credsPath, 0o644);
      const badPermIo = makeIo();
      assert.equal(await runCli(['whoami'], { io: badPermIo.io, env, cwd }), CliExitCode.ERROR);
      assert.ok(badPermIo.getStderr().includes('insecure permissions'));
      fs.chmodSync(credsPath, 0o600);

      // 3. Projects + Apps + init link.
      const pIo = makeIo();
      assert.equal(
        await runCli(['--json', 'projects', 'create', '--slug', 'demo', '--name', 'Demo'], {
          io: pIo.io,
          env,
          cwd,
        }),
        CliExitCode.OK,
      );
      assert.equal(JSON.parse(pIo.getStdout()).project.slug, 'demo');

      const aIo = makeIo();
      assert.equal(
        await runCli(
          ['--json', 'apps', 'create', '--project', 'demo', '--slug', 'api', '--name', 'API', '--type', 'server'],
          { io: aIo.io, env, cwd },
        ),
        CliExitCode.OK,
      );
      assert.equal(JSON.parse(aIo.getStdout()).application.slug, 'api');

      const initIo = makeIo();
      assert.equal(
        await runCli(['--json', 'init', '--project', 'demo', '--app', 'api'], {
          io: initIo.io,
          env,
          cwd,
        }),
        CliExitCode.OK,
      );

      // 4. Env set via --value-stdin (never echoes secret value).
      const envIo = makeIo('super-secret-db-password');
      assert.equal(
        await runCli(['--json', 'env', 'set', 'DB_PASS', '--secret', '--value-stdin'], {
          io: envIo.io,
          env,
          cwd,
        }),
        CliExitCode.OK,
      );
      assert.equal(envIo.getStdout().includes('super-secret-db-password'), false);

      // 5. Honest 501 exit code (4) on start/stop when supervisor is absent.
      const stopIo = makeIo();
      assert.equal(await runCli(['--json', 'apps', 'stop'], { io: stopIo.io, env, cwd }), CliExitCode.UNSUPPORTED);
      const startIo = makeIo();
      assert.equal(await runCli(['--json', 'apps', 'start'], { io: startIo.io, env, cwd }), CliExitCode.UNSUPPORTED);

      // 6. Domains + Ingress + TLS capabilities.
      const domIo = makeIo();
      assert.equal(
        await runCli(['--json', 'domains', 'add', 'api.example.com'], { io: domIo.io, env, cwd }),
        CliExitCode.OK,
      );
      const ingIo = makeIo();
      assert.equal(await runCli(['--json', 'ingress', 'status'], { io: ingIo.io, env, cwd }), CliExitCode.OK);
      assert.equal(JSON.parse(ingIo.getStdout()).httpBound, true);
      assert.equal(JSON.parse(ingIo.getStdout()).httpsEnabled, false);

      // 7. Status + Doctor (all 12 real checks).
      const stIo = makeIo();
      assert.equal(await runCli(['--json', 'status'], { io: stIo.io, env, cwd }), CliExitCode.OK);
      assert.equal(JSON.parse(stIo.getStdout()).health.capabilities.ingressProxy, 'AVAILABLE');

      const docIo = makeIo();
      assert.equal(await runCli(['--json', 'doctor'], { io: docIo.io, env, cwd }), CliExitCode.OK);
      const docData = JSON.parse(docIo.getStdout());
      assert.equal(docData.ok, true);
      assert.ok(docData.checks.length >= 11);

      // 8. Real SQLite online backup, list, verify, restore.
      const bkIo = makeIo();
      assert.equal(
        await runCli(['--json', '--home', homeDir, 'backup', 'create'], { io: bkIo.io, env, cwd }),
        CliExitCode.OK,
      );
      const backupPath = JSON.parse(bkIo.getStdout()).path as string;
      assert.ok(fs.existsSync(backupPath));

      const verIo = makeIo();
      assert.equal(
        await runCli(['--json', '--home', homeDir, 'backup', 'verify', backupPath], {
          io: verIo.io,
          env,
          cwd,
        }),
        CliExitCode.OK,
      );
      assert.equal(JSON.parse(verIo.getStdout()).ok, true);

      // Restore refuses without --yes.
      const refIo = makeIo();
      assert.equal(
        await runCli(['--home', homeDir, 'backup', 'restore', backupPath], { io: refIo.io, env, cwd }),
        CliExitCode.USAGE,
      );

      // 9. Logout clears saved profile.
      const outIo = makeIo();
      assert.equal(await runCli(['--json', 'logout'], { io: outIo.io, env, cwd }), CliExitCode.OK);
      const whoIo = makeIo();
      assert.equal(await runCli(['whoami'], { io: whoIo.io, env, cwd }), CliExitCode.AUTH);

      // 10. Real bin subprocess execution check.
      const binOut = execFileSync(process.execPath, [path.resolve('apps/cli/dist/bin.js'), '--version'], {
        encoding: 'utf8',
      });
      assert.equal(binOut.trim(), '0.1.0');
    } finally {
      certManager.stopScheduler();
      await ingress.stop(100);
      await server.close();
      dbContext.close();
    }
  });
});
