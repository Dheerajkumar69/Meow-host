import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  assertDeploymentTransition,
  assertPathWithinBase,
  assertPermission,
  assertSafeIdentifier,
  buildSanitizedEnv,
  canTransitionDeploymentState,
  ensureAppDirectories,
  ensurePlatformDirectories,
  hasPermission,
  isActiveDeploymentState,
  isSafeIdentifier,
  isTerminalDeploymentState,
  loadPlatformConfig,
  PathSecurityError,
  PlatformError,
  REDACTED,
  redactString,
  redactValue,
  resolveSafePath,
  runSafeCommand,
  StateTransitionError,
  TypedEventBus,
  ValidationError,
} from '../index.js';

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

describe('@meowdeploy/shared config', () => {
  it('loads safe unprivileged defaults under HOME', () => {
    const cfg = loadPlatformConfig({ env: { HOME: '/home/testuser' } });
    assert.equal(cfg.platformName, 'MeowDeploy');
    assert.equal(cfg.homeDir, '/home/testuser/.local/share/meowdeploy');
    assert.equal(cfg.server.host, '127.0.0.1');
    assert.equal(cfg.server.port, 4100);
    assert.equal(cfg.ingress.port, 8080);
    assert.equal(cfg.appPortRange.start, 31000);
    assert.equal(cfg.appPortRange.end, 31999);
    assert.equal(cfg.securityMode, 'trusted_single_user');
    assert.equal(cfg.startupMode, 'manual');
  });

  it('rejects privileged ports below 1024', () => {
    assert.throws(
      () => loadPlatformConfig({ env: { HOME: '/home/testuser', MEOWDEPLOY_PORT: '80' } }),
      ValidationError,
    );
    assert.throws(
      () => loadPlatformConfig({ env: { HOME: '/home/testuser', MEOWDEPLOY_INGRESS_PORT: '443' } }),
      ValidationError,
    );
  });

  it('rejects overlapping port configurations', () => {
    assert.throws(
      () =>
        loadPlatformConfig({
          env: { HOME: '/home/testuser' },
          overrides: { server: { port: 31005 } },
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        loadPlatformConfig({
          env: { HOME: '/home/testuser' },
          overrides: { server: { port: 8080 }, ingress: { port: 8080 } },
        }),
      ValidationError,
    );
  });

  it('rejects non-integer port env vars', () => {
    assert.throws(
      () => loadPlatformConfig({ env: { HOME: '/home/testuser', MEOWDEPLOY_PORT: '4100abc' } }),
      ValidationError,
    );
  });

  it('supports configurable platform name and home directory', () => {
    const cfg = loadPlatformConfig({
      env: {
        MEOWDEPLOY_PLATFORM_NAME: 'AcmeDeploy',
        MEOWDEPLOY_HOME: '/opt/user-space/acme',
      },
    });
    assert.equal(cfg.platformName, 'AcmeDeploy');
    assert.equal(cfg.homeDir, '/opt/user-space/acme');
  });
});

describe('@meowdeploy/shared paths', () => {
  it('validates safe identifiers strictly', () => {
    assert.equal(isSafeIdentifier('my-app_1.prod'), true);
    assert.equal(isSafeIdentifier('a'), true);
    assert.equal(isSafeIdentifier('../etc'), false);
    assert.equal(isSafeIdentifier('app..id'), false);
    assert.equal(isSafeIdentifier('AppUpper'), false);
    assert.equal(isSafeIdentifier(''), false);
    assert.throws(() => assertSafeIdentifier('bad/id', 'appId'), PathSecurityError);
  });

  it('blocks traversal, absolute overrides, and null bytes', () => {
    const base = makeTempDir('md-paths-');
    const safe = resolveSafePath(base, 'apps', 'demo', 'releases');
    assert.equal(safe, path.join(base, 'apps', 'demo', 'releases'));

    assert.throws(() => resolveSafePath(base, '../escape'), PathSecurityError);
    assert.throws(() => resolveSafePath(base, '/etc/passwd'), PathSecurityError);
    assert.throws(() => resolveSafePath(base, 'bad\0name'), PathSecurityError);
  });

  it('blocks symlink escapes outside base directory', () => {
    const base = makeTempDir('md-sym-base-');
    const outside = makeTempDir('md-sym-outside-');
    const linkPath = path.join(base, 'escape-link');
    fs.symlinkSync(outside, linkPath);

    assert.throws(
      () => assertPathWithinBase(base, path.join(linkPath, 'secret.txt')),
      PathSecurityError,
    );
    assert.throws(
      () => resolveSafePath(base, 'escape-link', 'new-file.txt'),
      PathSecurityError,
    );
  });

  it('creates platform and app directories with restrictive 0700 mode', () => {
    const home = makeTempDir('md-home-');
    const platformPaths = ensurePlatformDirectories(home);
    assert.equal(fs.statSync(platformPaths.encryption).mode & 0o777, 0o700);
    assert.equal(fs.statSync(platformPaths.agent).mode & 0o777, 0o700);
    assert.equal(fs.statSync(platformPaths.certificates).mode & 0o777, 0o700);

    const appPaths = ensureAppDirectories(home, 'web-app-1');
    assert.equal(fs.existsSync(appPaths.releases), true);
    assert.equal(fs.existsSync(appPaths.shared), true);
    assert.equal(fs.statSync(appPaths.root).mode & 0o777, 0o700);
  });
});

describe('@meowdeploy/shared deployment state machine', () => {
  it('permits full happy-path lifecycle', () => {
    const chain = [
      'REQUESTED',
      'QUEUED',
      'FETCHING_SOURCE',
      'PREPARING_ENVIRONMENT',
      'INSTALLING_DEPENDENCIES',
      'BUILDING',
      'PREPARING_RELEASE',
      'STARTING_CANDIDATE',
      'HEALTH_CHECK',
      'PROMOTING',
      'READY',
    ] as const;

    for (let i = 0; i < chain.length - 1; i += 1) {
      const from = chain[i]!;
      const to = chain[i + 1]!;
      assert.equal(canTransitionDeploymentState(from, to), true);
      assert.doesNotThrow(() => assertDeploymentTransition(from, to));
    }
    assert.equal(isActiveDeploymentState('BUILDING'), true);
    assert.equal(isTerminalDeploymentState('FAILED'), true);
    assert.equal(isActiveDeploymentState('READY'), false);
  });

  it('blocks skipping health check directly from BUILDING to READY', () => {
    assert.equal(canTransitionDeploymentState('BUILDING', 'READY'), false);
    assert.throws(() => assertDeploymentTransition('BUILDING', 'READY'), StateTransitionError);
  });

  it('allows retry from FAILED to QUEUED and rollback from READY', () => {
    assert.equal(canTransitionDeploymentState('FAILED', 'QUEUED'), true);
    assert.equal(canTransitionDeploymentState('READY', 'ROLLING_BACK'), true);
    assert.equal(canTransitionDeploymentState('PREPARING_ENVIRONMENT', 'PREPARING_RELEASE'), true);
  });
});

describe('@meowdeploy/shared rbac', () => {
  it('enforces role hierarchy accurately', () => {
    assert.equal(hasPermission('read_only', 'apps:read'), true);
    assert.equal(hasPermission('read_only', 'deployments:create'), false);
    assert.equal(hasPermission('developer', 'deployments:create'), true);
    assert.equal(hasPermission('developer', 'users:write'), false);
    assert.equal(hasPermission('admin', 'audit:read'), true);
    assert.equal(hasPermission('admin', 'users:write'), false);
    assert.equal(hasPermission('owner', 'users:write'), true);
    assert.throws(() => assertPermission('read_only', 'env:write'));
  });
});

describe('@meowdeploy/shared redaction', () => {
  it('masks sensitive keys, URL creds, bearer tokens, provider tokens, and extra secrets', () => {
    const out = redactValue(
      {
        app: 'demo',
        password: 'super-secret-password',
        headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdef' },
        repoUrl: 'https://user:ghp_1234567890abcdefghij1234@github.com/org/repo.git',
        note: 'token=myRawSecretToken and custom=topSecretValue99',
      },
      { extraSecrets: ['topSecretValue99'] },
    ) as Record<string, unknown>;

    assert.equal(out.app, 'demo');
    assert.equal(out.password, REDACTED);
    assert.equal((out.headers as Record<string, unknown>).Authorization, REDACTED);
    assert.equal(String(out.repoUrl).includes('ghp_'), false);
    assert.equal(String(out.note).includes('myRawSecretToken'), false);
    assert.equal(String(out.note).includes('topSecretValue99'), false);
  });

  it('redacts PEM private keys and handles circular objects', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----';
    assert.equal(redactString(pem), REDACTED);

    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    const redacted = redactValue(cyclic) as Record<string, unknown>;
    assert.equal(redacted.self, '[Circular]');
  });
});

describe('@meowdeploy/shared events and errors', () => {
  it('emits typed events and isolates listener errors', () => {
    const errors: unknown[] = [];
    const bus = new TypedEventBus({ onError: (_event, err) => errors.push(err) });
    const received: string[] = [];

    const off = bus.on('deployment.state_changed', () => {
      throw new Error('boom');
    });
    bus.on('deployment.state_changed', (payload) => {
      received.push(`${payload.from}->${payload.to}`);
    });

    bus.emit('deployment.state_changed', {
      deploymentId: 'dep-1',
      appId: 'app-1',
      from: 'QUEUED',
      to: 'FETCHING_SOURCE',
      timestamp: new Date().toISOString(),
    });

    assert.equal(errors.length, 1);
    assert.deepEqual(received, ['QUEUED->FETCHING_SOURCE']);
    off();
    assert.equal(bus.listenerCount('deployment.state_changed'), 1);
  });

  it('serializes PlatformError without internal message or stack', () => {
    const err = new PlatformError({
      code: 'INTERNAL_ERROR',
      statusCode: 500,
      publicMessage: 'Something went wrong.',
      internalMessage: 'sqlite locked at /secret/path',
    });
    const pub = err.toPublicJSON();
    assert.equal(pub.error.code, 'INTERNAL_ERROR');
    assert.equal(pub.error.message, 'Something went wrong.');
    assert.equal(JSON.stringify(pub).includes('sqlite'), false);
  });
});

describe('@meowdeploy/shared subprocess runner', () => {
  it('sanitizes env by allowlist and blocks platform secrets and LD_PRELOAD', () => {
    const env = buildSanitizedEnv({
      baseEnv: {
        PATH: '/usr/bin',
        HOME: '/home/u',
        UNLISTED_SECRET: 'nope',
        MEOWDEPLOY_MASTER_KEY: 'key',
        MEOWDEPLOY_SETUP_TOKEN: 'tok',
        LD_PRELOAD: '/evil.so',
      },
      env: {
        BUILD_FLAG: '1',
        MEOWDEPLOY_MASTER_KEY_V2: 'nope',
        RUNTIME_ONLY: 'blocked',
      },
      blockedKeys: ['RUNTIME_ONLY'],
    });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.BUILD_FLAG, '1');
    assert.equal(env.UNLISTED_SECRET, undefined);
    assert.equal(env.MEOWDEPLOY_MASTER_KEY, undefined);
    assert.equal(env.MEOWDEPLOY_MASTER_KEY_V2, undefined);
    assert.equal(env.MEOWDEPLOY_SETUP_TOKEN, undefined);
    assert.equal(env.LD_PRELOAD, undefined);
    assert.equal(env.RUNTIME_ONLY, undefined);
  });

  it('executes arg arrays without shell expansion and redacts streamed lines', async () => {
    const lines: string[] = [];
    const res = await runSafeCommand({
      command: process.execPath,
      args: [
        '-e',
        'console.log(process.argv[1]); console.error("leak=" + "superSecretVal42");',
        '$(echo PWNED); ls',
      ],
      extraSecrets: ['superSecretVal42'],
      onStdoutLine: (line) => lines.push(`out:${line}`),
      onStderrLine: (line) => lines.push(`err:${line}`),
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.cancelled, false);
    assert.equal(lines[0], 'out:$(echo PWNED); ls');
    assert.equal(lines[1], `err:leak=${REDACTED}`);
    assert.equal(res.stderr.includes('superSecretVal42'), false);
  });

  it('enforces cwd containment, timeouts, AbortSignal cancellation, and output overflow kill', async () => {
    const base = makeTempDir('md-sub-');
    assert.throws(
      () =>
        runSafeCommand({
          command: process.execPath,
          args: ['-e', ''],
          cwd: '/tmp',
          allowedCwdBase: base,
        }),
      PathSecurityError,
    );

    const timed = await runSafeCommand({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      timeoutMs: 120,
      killGraceMs: 200,
    });
    assert.equal(timed.timedOut, true);
    assert.notEqual(timed.exitCode, 0);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    const cancelled = await runSafeCommand({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      signal: controller.signal,
      killGraceMs: 200,
    });
    assert.equal(cancelled.cancelled, true);

    const overflow = await runSafeCommand({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(100000))'],
      maxOutputBytes: 4096,
      killGraceMs: 200,
    });
    assert.equal(overflow.outputTruncated, true);
  });

  it('splits huge newline-free output lines safely without unbounded buffering', async () => {
    const lines: string[] = [];
    const res = await runSafeCommand({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("X".repeat(500))'],
      maxLineLength: 128,
      onStdoutLine: (line) => lines.push(line),
    });
    assert.equal(res.exitCode, 0);
    assert.equal(lines.length, 4);
    assert.equal(lines[0]!.length, 128);
    assert.equal(lines[3]!.length, 116);
  });
});
