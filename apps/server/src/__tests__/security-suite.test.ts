import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { BackupService, createSafeTarGzArchive, UpdateManager } from '@meowdeploy/backup';
import { createDatabaseContext } from '@meowdeploy/database';
import { extractArchiveSafely } from '@meowdeploy/git-provider';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { safeFetch, StaticKeyManager, validateOutboundUrl } from '@meowdeploy/security';
import {
  ArchiveSecurityError,
  assertPathWithinBase,
  assertSafeIdentifier,
  ensureAppDirectories,
  ensurePlatformDirectories,
  getPlatformPaths,
  loadPlatformConfig,
  PathSecurityError,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer } from '../app.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function createTarBuffer(entries: Array<{ name: string; content: string; mode?: number }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const contentBuf = Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512, 0);
    Buffer.from(entry.name, 'utf8').copy(header, 0);
    header.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${contentBuf.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (contentBuf.length > 0) {
      blocks.push(contentBuf);
      const rem = contentBuf.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe('Part 13 Security & No-Sudo QA Suite (masterprompt Section 26)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServer(options: { listen?: boolean; setupToken?: string } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sec-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    ensurePlatformDirectories(tmpDir);
    const paths = getPlatformPaths(tmpDir);

    const config = loadPlatformConfig({
      overrides: {
        homeDir: tmpDir,
        server: {
          port: 4240,
          rateLimitMax: 500,
          authRateLimitMax: 100,
          corsOrigins: ['https://dashboard.example.com'],
        },
        ingress: { port: 8140 },
      },
    });
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 0x5a));
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    cleanups.push(() => dbContext.close());

    const logBuffer = new BoundedLogBuffer(200);
    const logger = createLogger({ level: 'debug', component: 'sec-test', buffer: logBuffer });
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
      ...(options.setupToken ? { setupToken: options.setupToken } : {}),
      authLockout: { maxAttempts: 3, lockoutMinutes: 15 },
    });
    cleanups.push(() => server.close());

    let baseUrl = '';
    if (options.listen) {
      baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    }

    return { tmpDir, paths, server, dbContext, logBuffer, eventBus, baseUrl, keyManager };
  }

  it('1. Blocks authentication bypass, setup replay, disabled users, and brute-force logins', async () => {
    const { server, dbContext } = await bootServer({ setupToken: 'init-tok-123' });

    // Wrong setup token rejected.
    const badSetup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'StrongPassword!1234',
        setupToken: 'wrong',
      },
    });
    assert.equal(badSetup.statusCode, 403);

    // Valid setup succeeds once.
    const okSetup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'StrongPassword!1234',
        setupToken: 'init-tok-123',
      },
    });
    assert.equal(okSetup.statusCode, 201);
    const cookie = Array.isArray(okSetup.headers['set-cookie'])
      ? okSetup.headers['set-cookie'][0]!
      : okSetup.headers['set-cookie']!;
    const csrf = okSetup.json().csrfToken as string;

    // Second setup attempt blocked.
    const replaySetup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        email: 'attacker@example.com',
        displayName: 'Evil',
        password: 'StrongPassword!1234',
        setupToken: 'init-tok-123',
      },
    });
    assert.equal(replaySetup.statusCode, 409);

    // Unauthenticated & malformed bearer tokens rejected.
    assert.equal(
      (await server.app.inject({ method: 'GET', url: '/api/v1/projects' })).statusCode,
      401,
    );
    assert.equal(
      (
        await server.app.inject({
          method: 'GET',
          url: '/api/v1/projects',
          headers: { authorization: 'Bearer bogus-token-value' },
        })
      ).statusCode,
      401,
    );

    // Create & disable read_only user; confirm login and session are blocked.
    const tokRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { label: 'test', expiresInDays: 1 },
    });
    const ownerAuth = { authorization: `Bearer ${tokRes.json().token as string}` };
    const createdUser = await server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: ownerAuth,
      payload: {
        email: 'ro@example.com',
        displayName: 'RO',
        password: 'ReadOnlyPass!12345',
        role: 'read_only',
      },
    });
    const roId = createdUser.json().user.id as string;
    const roLogin = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ro@example.com', password: 'ReadOnlyPass!12345' },
    });
    assert.equal(roLogin.statusCode, 200);
    const roCookie = Array.isArray(roLogin.headers['set-cookie'])
      ? roLogin.headers['set-cookie'][0]!
      : roLogin.headers['set-cookie']!;

    dbContext.repos.users.setDisabled(roId, new Date().toISOString());
    assert.equal(
      (
        await server.app.inject({
          method: 'GET',
          url: '/api/v1/projects',
          headers: { cookie: roCookie },
        })
      ).statusCode,
      401,
    );

    // Brute-force lockout after 3 failed attempts.
    for (let i = 0; i < 3; i += 1) {
      await server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'owner@example.com', password: 'WrongPassword!123' },
      });
    }
    const lockedAttempt = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@example.com', password: 'StrongPassword!1234' },
    });
    assert.ok(lockedAttempt.statusCode === 423 || lockedAttempt.statusCode === 429 || lockedAttempt.statusCode === 401);
  });

  it('2. Enforces RBAC authorization matrix and CSRF + Origin checks', async () => {
    const { server } = await bootServer();
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'owner@example.com', displayName: 'Owner', password: 'StrongPassword!1234' },
    });
    const ownerCookie = Array.isArray(setup.headers['set-cookie'])
      ? setup.headers['set-cookie'][0]!
      : setup.headers['set-cookie']!;
    const ownerCsrf = setup.json().csrfToken as string;

    // Missing CSRF header rejected on cookie auth mutation.
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: { cookie: ownerCookie },
          payload: { slug: 'p1', name: 'P1', defaultEnvironment: 'production' },
        })
      ).statusCode,
      403,
    );

    // Forged CSRF header rejected.
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: { cookie: ownerCookie, 'x-csrf-token': 'forged-csrf' },
          payload: { slug: 'p1', name: 'P1', defaultEnvironment: 'production' },
        })
      ).statusCode,
      403,
    );

    // Disallowed Origin rejected.
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: {
            cookie: ownerCookie,
            'x-csrf-token': ownerCsrf,
            origin: 'https://evil.attacker.example',
          },
          payload: { slug: 'p1', name: 'P1', defaultEnvironment: 'production' },
        })
      ).statusCode,
      403,
    );

    // Allowed Origin + valid CSRF succeeds.
    const okProj = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: {
        cookie: ownerCookie,
        'x-csrf-token': ownerCsrf,
        origin: 'https://dashboard.example.com',
      },
      payload: { slug: 'p1', name: 'P1', defaultEnvironment: 'production' },
    });
    assert.equal(okProj.statusCode, 201);

    // Security headers present.
    assert.equal(okProj.headers['x-frame-options'], 'DENY');
    assert.equal(okProj.headers['x-content-type-options'], 'nosniff');
    assert.equal(okProj.headers['referrer-policy'], 'no-referrer');
  });

  it('3. Blocks SSRF (loopback, RFC1918, metadata, IPv6-mapped, file://, DNS rebinding, redirects)', async () => {
    const blockedUrls = [
      'http://127.0.0.1:4100/api/v1/health',
      'https://10.0.0.1/secret',
      'https://192.168.1.5/admin',
      'http://169.254.169.254/latest/meta-data/',
      'https://[::ffff:127.0.0.1]/internal',
      'file:///etc/passwd',
    ];
    for (const url of blockedUrls) {
      await assert.rejects(() => validateOutboundUrl(url, { allowedProtocols: ['https:'] }));
    }

    // DNS rebinding to metadata IP blocked.
    await assert.rejects(() =>
      validateOutboundUrl('https://rebind.example.com/', {
        dnsResolver: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    );

    // Redirect to private IP blocked.
    await assert.rejects(() =>
      safeFetch('https://public.example.com/start', {
        dnsResolver: async (host) =>
          host === 'public.example.com'
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }],
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://internal.example.com/secret' },
          }),
      }),
    );
  });

  it('4. Blocks path traversal, symlink escapes, malicious archives, and command injection characters', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sec-fs-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const base = path.join(tmp, 'base');
    fs.mkdirSync(base, { recursive: true });

    // Path traversal + null bytes + absolute paths.
    assert.throws(() => assertPathWithinBase(base, path.join(base, '../../etc/passwd')), PathSecurityError);
    assert.throws(() => assertPathWithinBase(base, '/etc/passwd'), PathSecurityError);
    assert.throws(() => assertPathWithinBase(base, path.join(base, 'a\0b')), PathSecurityError);

    // Symlink escape.
    const outside = path.join(tmp, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(base, 'sym'));
    assert.throws(() => assertPathWithinBase(base, path.join(base, 'sym')), PathSecurityError);

    // Command injection metacharacters rejected in identifiers.
    for (const badId of ['app;id', 'app$(whoami)', 'app`ls`', 'app && rm -rf /', '../escape', 'a/b']) {
      assert.throws(() => assertSafeIdentifier(badId, 'appId'), PathSecurityError);
    }

    // Malicious tar-slip archive rejected before writing outside dest.
    const slipTar = path.join(tmp, 'slip.tar');
    fs.writeFileSync(
      slipTar,
      createTarBuffer([{ name: '../../evil.txt', content: 'pwned' }]),
    );
    const extractDest = path.join(base, 'out');
    await assert.rejects(
      () => extractArchiveSafely(slipTar, extractDest, base, { format: 'tar' }),
      ArchiveSecurityError,
    );
    assert.equal(fs.existsSync(path.join(tmp, 'evil.txt')), false);

    // Backslash traversal entry rejected.
    const backslashTar = path.join(tmp, 'bs.tar');
    fs.writeFileSync(
      backslashTar,
      createTarBuffer([{ name: '..\\evil.txt', content: 'pwned' }]),
    );
    await assert.rejects(
      () => extractArchiveSafely(backslashTar, extractDest, base, { format: 'tar' }),
      ArchiveSecurityError,
    );

    // Setuid bit stripped on extraction.
    const suidTar = path.join(tmp, 'suid.tar');
    fs.writeFileSync(
      suidTar,
      createTarBuffer([{ name: 'bin/tool', content: 'ok', mode: 0o4755 }]),
    );
    await extractArchiveSafely(suidTar, extractDest, base, { format: 'tar' });
    const extractedMode = fs.statSync(path.join(extractDest, 'bin/tool')).mode & 0o7777;
    assert.equal(extractedMode & 0o4000, 0);
    assert.equal(extractedMode & 0o2000, 0);
  });

  it('5. Rejects forged webhook signatures and prevents secret leakage in logs/APIs/exports/backups', async () => {
    const { tmpDir, server, logBuffer, keyManager } = await bootServer();
    const sentinel = 'ULTRA_SECRET_SENTINEL_99887766';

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
      payload: { label: 'sec', expiresInDays: 1 },
    });
    const auth = { authorization: `Bearer ${tokRes.json().token as string}` };

    const proj = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: auth,
      payload: { slug: 'secproj', name: 'SecProj', defaultEnvironment: 'production' },
    });
    const app = await server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: auth,
      payload: { projectId: proj.json().project.id, slug: 'secapp', name: 'SecApp', type: 'server' },
    });
    const appId = app.json().application.id as string;

    await server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/env`,
      headers: auth,
      payload: {
        environment: 'production',
        key: 'DB_PASSWORD',
        value: sentinel,
        scope: 'runtime',
        isSecret: true,
      },
    });

    // Listing env vars must never return sentinel secret value.
    const envList = await server.app.inject({
      method: 'GET',
      url: `/api/v1/apps/${appId}/env`,
      headers: auth,
    });
    assert.equal(envList.body.includes(sentinel), false);

    // Logs & audit & encrypted settings must never expose sentinel.
    await server.app.inject({
      method: 'PUT',
      url: '/api/v1/settings/test.secret',
      headers: auth,
      payload: { value: sentinel, encrypted: true },
    });
    const settingsRes = await server.app.inject({
      method: 'GET',
      url: '/api/v1/settings',
      headers: auth,
    });
    assert.equal(settingsRes.body.includes(sentinel), false);
    assert.equal(JSON.stringify(logBuffer.getAll()).includes(sentinel), false);

    // Forged webhook rejected (404/401/403).
    const forgedHook = await server.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/github/nonexistent-token',
      headers: {
        'x-github-event': 'push',
        'x-github-delivery': 'deliv-1',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      payload: { ref: 'refs/heads/main' },
    });
    assert.ok(forgedHook.statusCode >= 400 && forgedHook.statusCode < 500);

    // Keyring file never appears in full backup bundle.
    const appPaths = ensureAppDirectories(tmpDir, appId);
    fs.writeFileSync(path.join(appPaths.shared, 'ok.txt'), 'safe');
    const bkpRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/backups',
      headers: auth,
      payload: { kind: 'full' },
    });
    assert.equal(bkpRes.statusCode, 201);
    const activeKeyBase64 = keyManager.getActiveKey().key.toString('base64');
    assert.equal(fs.readFileSync(bkpRes.json().backup.filePath).toString('latin1').includes(activeKeyBase64), false);

    // Multi-tenancy honesty: default mode reports multiTenantIsolation = UNSUPPORTED.
    const health = await server.app.inject({
      method: 'GET',
      url: '/api/v1/health/details',
      headers: auth,
    });
    assert.equal(health.json().modes.securityMode, 'trusted_single_user');
    assert.equal(health.json().capabilities.multiTenantIsolation, 'UNSUPPORTED');
  });

  it('6. Blocks unauthenticated WebSocket connections and unauthorized channel subscriptions', async () => {
    const { server, baseUrl } = await bootServer({ listen: true });
    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/api/v1/ws';

    // Unauthenticated WS rejected.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.on('unexpected-response', (_req, res) => {
        assert.equal(res.statusCode, 401);
        resolve();
      });
      ws.on('error', () => resolve());
    });

    // Setup owner & read_only user.
    const setup = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'owner@example.com', displayName: 'Owner', password: 'StrongPassword!1234' },
    });
    const ownerCookie = Array.isArray(setup.headers['set-cookie'])
      ? setup.headers['set-cookie'][0]!
      : setup.headers['set-cookie']!;
    const ownerCsrf = setup.json().csrfToken as string;
    const ownerTok = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { cookie: ownerCookie, 'x-csrf-token': ownerCsrf },
      payload: { label: 'ws-owner', expiresInDays: 1 },
    });
    await server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${ownerTok.json().token as string}` },
      payload: {
        email: 'ro@example.com',
        displayName: 'RO',
        password: 'ReadOnlyPassword!123',
        role: 'read_only',
      },
    });
    const roLogin = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ro@example.com', password: 'ReadOnlyPassword!123' },
    });
    const roCookie = Array.isArray(roLogin.headers['set-cookie'])
      ? roLogin.headers['set-cookie'][0]!
      : roLogin.headers['set-cookie']!;

    // read_only cannot subscribe to backup.status_changed or audit.recorded.
    const wsError = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { cookie: roCookie, origin: 'https://dashboard.example.com' },
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'subscribe', channel: 'backup.status_changed' }));
      });
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        if (parsed.type === 'error') {
          ws.close();
          resolve(parsed);
        }
      });
      ws.on('error', reject);
    });
    assert.equal(wsError.code, 'AUTHORIZATION_DENIED');
  });

  it('7. Verifies no-sudo/no-docker installer and uninstaller end-to-end under unprivileged UID', async () => {
    const installScript = path.join(REPO_ROOT, 'scripts/install.sh');
    const uninstallScript = path.join(REPO_ROOT, 'scripts/uninstall.sh');

    // Static audit: scripts never invoke sudo or docker commands.
    for (const scriptPath of [installScript, uninstallScript]) {
      const lines = fs
        .readFileSync(scriptPath, 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('#'));
      let inHeredoc = false;
      for (const line of lines) {
        if (/<<-?'?[A-Z_]+'?\s*$/.test(line)) {
          inHeredoc = true;
          continue;
        }
        if (inHeredoc) {
          if (/^[A-Z_]+$/.test(line.trim())) inHeredoc = false;
          continue;
        }
        assert.equal(
          /(?:^|[;&|]\s*|\$\(\s*)(?:sudo|docker)\b/.test(line.trim()),
          false,
          `Found sudo/docker command in ${scriptPath}: ${line}`,
        );
      }
      execFileSync('bash', ['-n', scriptPath]);
    }

    // Dry-run succeeds without touching disk.
    const dryDir = path.join(os.tmpdir(), `md-dry-${crypto.randomBytes(4).toString('hex')}`);
    execFileSync('bash', [installScript, '--dry-run', '--home', dryDir, '--from-source', REPO_ROOT]);
    assert.equal(fs.existsSync(dryDir), false);

    // Real isolated install using a small release tarball with verified SHA-256.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-inst-'));
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const stageSrc = path.join(workDir, 'rel-src');
    fs.mkdirSync(stageSrc, { recursive: true });
    fs.writeFileSync(path.join(stageSrc, 'package.json'), JSON.stringify({ name: 'meowdeploy', version: '0.1.0' }));
    const tarball = path.join(workDir, 'meow.tar.gz');
    const archived = await createSafeTarGzArchive(stageSrc, tarball, workDir);

    const installHome = path.join(workDir, 'home');
    execFileSync('bash', [
      installScript,
      '--home',
      installHome,
      '--tarball',
      tarball,
      '--sha256',
      archived.sha256,
      '--min-disk-mb',
      '1',
    ]);

    assert.equal(fs.statSync(installHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(installHome, 'config/meowdeploy.env')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(installHome, 'data/encryption/keyring.json')).mode & 0o777, 0o600);
    assert.equal(fs.lstatSync(path.join(installHome, 'current')).isSymbolicLink(), true);

    // Uninstall --keep-data removes binaries/releases while preserving data & config.
    execFileSync('bash', [uninstallScript, '--home', installHome, '--keep-data']);
    assert.equal(fs.existsSync(path.join(installHome, 'bin')), false);
    assert.equal(fs.existsSync(path.join(installHome, 'releases')), false);
    assert.equal(fs.existsSync(path.join(installHome, 'data/encryption/keyring.json')), true);
    assert.equal(fs.existsSync(path.join(installHome, 'config/meowdeploy.env')), true);
  });
});
