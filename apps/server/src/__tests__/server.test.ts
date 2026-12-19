import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket from 'ws';
import { BuildCacheManager } from '@meowdeploy/build-engine';
import { createDatabaseContext, type DatabaseContext } from '@meowdeploy/database';
import { DeploymentEngine } from '@meowdeploy/deployment-engine';
import { BoundedLogBuffer, createLogger, type Logger } from '@meowdeploy/logging';
import { RuntimeManager } from '@meowdeploy/runtime-manager';
import { FileKeyManager, generateTotpCode } from '@meowdeploy/security';
import {
  ensureAppDirectories,
  ensurePlatformDirectories,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer, type ServerInstance } from '../app.js';
import {
  getSetupTokenFilePath,
  resolveOrCreateSetupToken,
} from '../security/setup-token.js';

interface TestHarness {
  homeDir: string;
  dbContext: DatabaseContext;
  keyManager: FileKeyManager;
  logger: Logger;
  eventBus: TypedEventBus<PlatformEventMap>;
  server: ServerInstance;
  clockMs: number;
  cleanup(): Promise<void>;
}

const activeHarnesses: TestHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await h.cleanup();
  }
});

async function createTestHarness(options?: {
  setupToken?: string;
  setupTokenFilePath?: string;
  corsOrigins?: string[];
  rateLimitMax?: number;
  authRateLimitMax?: number;
  exposeOpenApi?: boolean;
  wsSessionCheckIntervalMs?: number;
  host?: string;
}): Promise<TestHarness> {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowdeploy-srv-'));
  const paths = ensurePlatformDirectories(homeDir);
  const config = loadPlatformConfig({
    overrides: {
      homeDir,
      server: {
        host: options?.host ?? '127.0.0.1',
        port: 4199,
        corsOrigins: options?.corsOrigins ?? ['https://panel.example.test'],
        rateLimitMax: options?.rateLimitMax ?? 500,
        authRateLimitMax: options?.authRateLimitMax ?? 50,
      },
    },
  });

  const logger = createLogger({
    level: 'debug',
    component: 'test',
    buffer: new BoundedLogBuffer(500),
    sinks: [],
  });
  const eventBus = new TypedEventBus<PlatformEventMap>();
  const keyManager = FileKeyManager.load({
    filePath: path.join(paths.encryption, 'keyring.json'),
    allowCreate: true,
  });
  const dbContext = await createDatabaseContext({
    dbPath: paths.databaseFile,
    keyManager,
    backupDir: paths.databaseBackups,
    backupBaseDir: paths.root,
  });

  const harness: TestHarness = {
    homeDir,
    dbContext,
    keyManager,
    logger,
    eventBus,
    clockMs: Date.UTC(2026, 11, 19, 12, 0, 0),
    server: null as unknown as ServerInstance,
    async cleanup() {
      await harness.server.close();
      eventBus.removeAllListeners();
      dbContext.close();
      logger.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    },
  };

  harness.server = await createServer({
    config,
    dbContext,
    keyManager,
    logger,
    eventBus,
    runtimeManager: new RuntimeManager({
      homeDir,
      runtimesRepo: dbContext.repos.runtimes,
    }),
    buildCache: new BuildCacheManager(homeDir),
    ...(options?.setupToken !== undefined ? { setupToken: options.setupToken } : {}),
    ...(options?.setupTokenFilePath !== undefined
      ? { setupTokenFilePath: options.setupTokenFilePath }
      : {}),
    ...(options?.exposeOpenApi !== undefined ? { exposeOpenApi: options.exposeOpenApi } : {}),
    ...(options?.wsSessionCheckIntervalMs !== undefined
      ? { wsSessionCheckIntervalMs: options.wsSessionCheckIntervalMs }
      : {}),
    now: () => new Date(harness.clockMs),
    authLockout: { maxAttempts: 3, lockoutMinutes: 15 },
  });

  activeHarnesses.push(harness);
  return harness;
}

function extractCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!setCookieHeader) return cookies;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    const pair = raw.split(';')[0] ?? '';
    const idx = pair.indexOf('=');
    if (idx > 0) {
      cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
  }
  return cookies;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function setupOwner(h: TestHarness, extra?: { setupToken?: string }) {
  const res = await h.server.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: {
      email: 'owner@example.test',
      displayName: 'Site Owner',
      password: 'CorrectHorseBatteryStaple!1',
      ...(extra?.setupToken ? { setupToken: extra.setupToken } : {}),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json() as { user: { id: string; role: string; email: string }; csrfToken: string };
  const cookies = extractCookies(res.headers['set-cookie']);
  return { res, body, cookies };
}

describe('apps/server — Part 3 foundation', () => {
  it('enforces first-run setup atomicity, setup token file cleanup, and bad Origin rejection', async () => {
    const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowdeploy-tok-'));
    try {
      const cfg = loadPlatformConfig({
        overrides: { homeDir: tokenDir, server: { host: '0.0.0.0', port: 4188 } },
      });
      const resolved = resolveOrCreateSetupToken({ config: cfg, isInitialized: false, env: {} });
      assert.ok(resolved.setupToken);
      assert.equal(resolved.setupTokenFilePath, getSetupTokenFilePath(tokenDir));
      assert.equal(fs.statSync(resolved.setupTokenFilePath!).mode & 0o777, 0o600);

      const h = await createTestHarness({
        setupToken: resolved.setupToken,
        setupTokenFilePath: resolved.setupTokenFilePath,
      });

      const statusBefore = await h.server.app.inject({
        method: 'GET',
        url: '/api/v1/auth/setup-status',
      });
      assert.equal(statusBefore.statusCode, 200);
      assert.equal(statusBefore.json().initialized, false);
      assert.equal(statusBefore.json().setupTokenRequired, true);

      // Bad origin rejected.
      const badOrigin = await h.server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        headers: { origin: 'https://evil.example.org' },
        payload: {
          email: 'owner@example.test',
          displayName: 'Owner',
          password: 'StrongPassword!123',
          setupToken: resolved.setupToken,
        },
      });
      assert.equal(badOrigin.statusCode, 403);

      // Missing/wrong setup token rejected.
      const wrongTok = await h.server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          email: 'owner@example.test',
          displayName: 'Owner',
          password: 'StrongPassword!123',
          setupToken: 'wrong-token',
        },
      });
      assert.equal(wrongTok.statusCode, 403);

      // Concurrent setup race: exactly one succeeds (201), other gets 409.
      const [r1, r2] = await Promise.all([
        h.server.app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: {
            email: 'owner1@example.test',
            displayName: 'Owner 1',
            password: 'StrongPassword!123',
            setupToken: resolved.setupToken,
          },
        }),
        h.server.app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: {
            email: 'owner2@example.test',
            displayName: 'Owner 2',
            password: 'StrongPassword!123',
            setupToken: resolved.setupToken,
          },
        }),
      ]);
      const statuses = [r1.statusCode, r2.statusCode].sort();
      assert.deepEqual(statuses, [201, 409]);

      // Token file must be deleted after completion.
      assert.equal(fs.existsSync(resolved.setupTokenFilePath!), false);
      assert.equal(h.dbContext.repos.users.count(), 1);
    } finally {
      fs.rmSync(tokenDir, { recursive: true, force: true });
    }
  });

  it('rejects non-loopback setup when no setup token is configured', async () => {
    const h = await createTestHarness();
    const res = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      remoteAddress: '203.0.113.10',
      payload: {
        email: 'attacker@example.test',
        displayName: 'Attacker',
        password: 'StrongPassword!123',
      },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(h.dbContext.repos.users.count(), 0);
  });

  it('handles login, cookie attributes, lockout, logout, and unknown-user uniform 401', async () => {
    const h = await createTestHarness();
    const { res: setupRes, cookies, body } = await setupOwner(h);
    const rawSetCookie = String(setupRes.headers['set-cookie']);
    assert.match(rawSetCookie, /md_session=/);
    assert.match(rawSetCookie, /HttpOnly/i);
    assert.match(rawSetCookie, /SameSite=Lax/i);
    assert.ok(cookies.md_session);
    assert.ok(cookies.md_csrf);

    // Unknown user returns 401 with uniform message.
    const unknown = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'nobody@example.test', password: 'WrongPassword!123' },
    });
    assert.equal(unknown.statusCode, 401);
    assert.equal(unknown.json().error.message, 'Invalid email or password.');

    // Trigger lockout after 3 wrong attempts.
    for (let i = 0; i < 3; i += 1) {
      const fail = await h.server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'owner@example.test', password: 'WrongPassword!123' },
      });
      assert.equal(fail.statusCode, 401);
    }

    const locked = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@example.test', password: 'CorrectHorseBatteryStaple!1' },
    });
    assert.equal(locked.statusCode, 429);
    assert.equal(locked.json().error.code, 'RATE_LIMITED');

    // Advance clock past lockout window.
    h.clockMs += 16 * 60_000;
    const unlocked = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@example.test', password: 'CorrectHorseBatteryStaple!1' },
    });
    assert.equal(unlocked.statusCode, 200);
    assert.equal(unlocked.json().user.failedLoginAttempts, 0);

    // Logout revokes the original session.
    const logout = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        cookie: cookieHeader(cookies),
        'x-csrf-token': body.csrfToken,
      },
    });
    assert.equal(logout.statusCode, 200);

    const afterLogout = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: cookieHeader(cookies) },
    });
    assert.equal(afterLogout.statusCode, 401);
  });

  it('supports TOTP 2FA enrollment, replay protection, one-time recovery codes, and disable', async () => {
    const h = await createTestHarness();
    const { cookies, body } = await setupOwner(h);

    const enroll = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/totp/setup',
      headers: { cookie: cookieHeader(cookies), 'x-csrf-token': body.csrfToken },
      payload: { currentPassword: 'CorrectHorseBatteryStaple!1' },
    });
    assert.equal(enroll.statusCode, 200);
    const { secret, otpauthUri, recoveryCodes } = enroll.json() as {
      secret: string;
      otpauthUri: string;
      recoveryCodes: string[];
    };
    assert.ok(otpauthUri.startsWith('otpauth://totp/'));
    assert.equal(recoveryCodes.length, 10);

    const code = generateTotpCode(secret, { timestampMs: h.clockMs });
    const verify = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/totp/verify',
      headers: { cookie: cookieHeader(cookies), 'x-csrf-token': body.csrfToken },
      payload: { code },
    });
    assert.equal(verify.statusCode, 200);
    assert.equal(verify.json().totpEnabled, true);

    // Login without TOTP fails with totpRequired: true.
    const noCode = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@example.test', password: 'CorrectHorseBatteryStaple!1' },
    });
    assert.equal(noCode.statusCode, 401);
    assert.equal(noCode.json().error.details.totpRequired, true);

    // Replay of the same TOTP step must fail.
    const replay = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'owner@example.test',
        password: 'CorrectHorseBatteryStaple!1',
        totpCode: code,
      },
    });
    assert.equal(replay.statusCode, 401);

    // Concurrent replay race with same nextCode: exactly one succeeds, one fails 401.
    h.clockMs += 30_000;
    const nextCode = generateTotpCode(secret, { timestampMs: h.clockMs });
    const [raceA, raceB] = await Promise.all([
      h.server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          email: 'owner@example.test',
          password: 'CorrectHorseBatteryStaple!1',
          totpCode: nextCode,
        },
      }),
      h.server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          email: 'owner@example.test',
          password: 'CorrectHorseBatteryStaple!1',
          totpCode: nextCode,
        },
      }),
    ]);
    assert.deepEqual([raceA.statusCode, raceB.statusCode].sort(), [200, 401]);

    // Recovery code works once, then fails.
    const rc = recoveryCodes[0]!;
    const rcFirst = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'owner@example.test',
        password: 'CorrectHorseBatteryStaple!1',
        recoveryCode: rc,
      },
    });
    assert.equal(rcFirst.statusCode, 200);

    const rcSecond = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'owner@example.test',
        password: 'CorrectHorseBatteryStaple!1',
        recoveryCode: rc,
      },
    });
    assert.equal(rcSecond.statusCode, 401);

    // Disable requires password + valid code.
    h.clockMs += 30_000;
    const disableCode = generateTotpCode(secret, { timestampMs: h.clockMs });
    const disabled = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/totp/disable',
      headers: { cookie: cookieHeader(cookies), 'x-csrf-token': body.csrfToken },
      payload: {
        currentPassword: 'CorrectHorseBatteryStaple!1',
        totpCode: disableCode,
      },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().totpEnabled, false);
  });

  it('enforces CSRF, CORS, Helmet headers, safe validation errors, and rate limits', async () => {
    const h = await createTestHarness({ rateLimitMax: 20 });
    const { cookies, body } = await setupOwner(h);

    // Security headers present, HSTS omitted on plain HTTP, x-powered-by absent.
    const health = await h.server.app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['x-frame-options'], 'DENY');
    assert.ok(health.headers['content-security-policy']);
    assert.ok(health.headers['x-request-id']);
    assert.equal(health.headers['strict-transport-security'], undefined);
    assert.equal(health.headers['x-powered-by'], undefined);

    // CORS allowlist accepts configured origin and rejects others.
    const allowedCors = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'https://panel.example.test' },
    });
    assert.equal(allowedCors.headers['access-control-allow-origin'], 'https://panel.example.test');
    const deniedCors = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'https://evil.example.org' },
    });
    assert.equal(deniedCors.headers['access-control-allow-origin'], undefined);

    // Cookie mutation without X-CSRF-Token rejected.
    const noCsrf = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: cookieHeader(cookies) },
      payload: { slug: 'demo', name: 'Demo' },
    });
    assert.equal(noCsrf.statusCode, 403);

    // Validation error must not echo rejected secret/password values.
    const badLogin = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'not-an-email', password: 'ULTRA_SECRET_VALUE_999' },
    });
    assert.equal(badLogin.statusCode, 400);
    assert.equal(badLogin.body.includes('ULTRA_SECRET_VALUE_999'), false);

    // Bearer token skips CSRF.
    const tokenRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { cookie: cookieHeader(cookies), 'x-csrf-token': body.csrfToken },
      payload: { label: 'cli-test', expiresInDays: 30 },
    });
    assert.equal(tokenRes.statusCode, 201);
    const apiToken = tokenRes.json().token as string;
    assert.ok(apiToken.startsWith('mdt_'));

    const sessionsList = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/auth/sessions',
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(sessionsList.statusCode, 200);
    assert.equal(sessionsList.body.includes('tokenHash'), false);
    assert.equal(sessionsList.body.includes(apiToken), false);

    // Create project via Bearer without X-CSRF-Token.
    const prjRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { slug: 'bearer-prj', name: 'Bearer Project' },
    });
    assert.equal(prjRes.statusCode, 201);

    // Rate limit enforcement returns 429 RATE_LIMITED once exceeded.
    let saw429 = false;
    for (let i = 0; i < 25; i += 1) {
      const r = await h.server.app.inject({ method: 'GET', url: '/api/v1/health' });
      if (r.statusCode === 429) {
        assert.equal(r.json().error.code, 'RATE_LIMITED');
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true, 'expected @fastify/rate-limit to trigger 429');
  });

  it('enforces RBAC, last-owner protection, and cross-user session isolation', async () => {
    const h = await createTestHarness();
    const { body: ownerBody, cookies: ownerCookies } = await setupOwner(h);
    const ownerHeaders = {
      cookie: cookieHeader(ownerCookies),
      'x-csrf-token': ownerBody.csrfToken,
    };

    // Cannot demote or disable the last active owner.
    const demoteLast = await h.server.app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${ownerBody.user.id}`,
      headers: ownerHeaders,
      payload: { role: 'admin' },
    });
    assert.equal(demoteLast.statusCode, 409);

    const disableLast = await h.server.app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${ownerBody.user.id}`,
      headers: ownerHeaders,
      payload: { disabled: true },
    });
    assert.equal(disableLast.statusCode, 409);

    // Create admin and read_only users.
    const adminCreate = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: ownerHeaders,
      payload: {
        email: 'admin@example.test',
        displayName: 'Admin',
        password: 'AdminPassword!123',
        role: 'admin',
      },
    });
    assert.equal(adminCreate.statusCode, 201);

    const viewerCreate = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: ownerHeaders,
      payload: {
        email: 'viewer@example.test',
        displayName: 'Viewer',
        password: 'ViewerPassword!123',
        role: 'read_only',
      },
    });
    assert.equal(viewerCreate.statusCode, 201);
    const viewerId = viewerCreate.json().user.id as string;

    const adminLogin = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@example.test', password: 'AdminPassword!123' },
    });
    const adminCookies = extractCookies(adminLogin.headers['set-cookie']);
    const adminHeaders = {
      cookie: cookieHeader(adminCookies),
      'x-csrf-token': adminLogin.json().csrfToken as string,
    };

    // Admin cannot create an owner or modify an owner.
    const adminCreateOwner = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: adminHeaders,
      payload: {
        email: 'sneaky@example.test',
        displayName: 'Sneaky',
        password: 'SneakyPassword!123',
        role: 'owner',
      },
    });
    assert.equal(adminCreateOwner.statusCode, 403);

    const adminEditOwner = await h.server.app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${ownerBody.user.id}`,
      headers: adminHeaders,
      payload: { displayName: 'Hacked' },
    });
    assert.equal(adminEditOwner.statusCode, 403);

    // Viewer can read projects but cannot write or read audit logs.
    const viewerLogin = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'viewer@example.test', password: 'ViewerPassword!123' },
    });
    const viewerCookies = extractCookies(viewerLogin.headers['set-cookie']);
    const viewerCsrf = viewerLogin.json().csrfToken as string;

    const viewerRead = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: { cookie: cookieHeader(viewerCookies) },
    });
    assert.equal(viewerRead.statusCode, 200);

    const viewerWrite = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: cookieHeader(viewerCookies), 'x-csrf-token': viewerCsrf },
      payload: { slug: 'no', name: 'No' },
    });
    assert.equal(viewerWrite.statusCode, 403);

    const viewerAudit = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/audit',
      headers: { cookie: cookieHeader(viewerCookies) },
    });
    assert.equal(viewerAudit.statusCode, 403);

    // Viewer cannot revoke owner's session.
    const ownerSessions = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/auth/sessions',
      headers: ownerHeaders,
    });
    const ownerSessionId = ownerSessions.json().items[0].id as string;
    const crossRevoke = await h.server.app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/sessions/${ownerSessionId}`,
      headers: { cookie: cookieHeader(viewerCookies), 'x-csrf-token': viewerCsrf },
    });
    assert.equal(crossRevoke.statusCode, 404);

    // Disabling viewer revokes their active sessions immediately.
    const disableViewer = await h.server.app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${viewerId}`,
      headers: ownerHeaders,
      payload: { disabled: true },
    });
    assert.equal(disableViewer.statusCode, 200);

    const viewerAfterDisable = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: cookieHeader(viewerCookies) },
    });
    assert.equal(viewerAfterDisable.statusCode, 401);
  });

  it('covers projects, apps, redacted env vars, domains, deployments, settings, audit, and OpenAPI', async () => {
    const h = await createTestHarness();
    const { body, cookies } = await setupOwner(h);
    const headers = {
      cookie: cookieHeader(cookies),
      'x-csrf-token': body.csrfToken,
    };

    // OpenAPI requires auth by default.
    const openapiAnon = await h.server.app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    assert.equal(openapiAnon.statusCode, 401);

    const openapiAuth = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/openapi.json',
      headers,
    });
    assert.equal(openapiAuth.statusCode, 200);
    assert.equal(openapiAuth.json().openapi, '3.1.0');
    assert.ok(openapiAuth.json().paths['/api/v1/projects']);

    // Health details reports honest capabilities.
    const details = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/health/details',
      headers,
    });
    assert.equal(details.statusCode, 200);
    assert.equal(details.json().database.ok, true);
    assert.equal(details.json().capabilities.deploymentEngine, 'UNSUPPORTED');
    assert.equal(details.json().capabilities.privilegedPorts, 'BLOCKED_BY_ADMIN_PERMISSIONS');

    // Create project & app; reject traversal rootDirectory.
    const prj = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers,
      payload: { slug: 'web-core', name: 'Web Core' },
    });
    assert.equal(prj.statusCode, 201);
    const projectId = prj.json().project.id as string;

    const badApp = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers,
      payload: {
        projectId,
        slug: 'bad',
        name: 'Bad',
        rootDirectory: '../../etc',
      },
    });
    assert.equal(badApp.statusCode, 400);
    assert.equal(badApp.json().error.code, 'PATH_SECURITY_ERROR');

    const appRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers,
      payload: { projectId, slug: 'api', name: 'API Service', type: 'server' },
    });
    assert.equal(appRes.statusCode, 201);
    const appId = appRes.json().application.id as string;

    // Env vars: secret value is NEVER returned or audited.
    const secretVal = 'super_secret_db_password_XYZ987';
    const setEnv = await h.server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/env`,
      headers,
      payload: {
        key: 'DATABASE_URL',
        value: secretVal,
        environment: 'production',
        scope: 'runtime',
        isSecret: true,
      },
    });
    assert.equal(setEnv.statusCode, 200);
    assert.equal(setEnv.body.includes(secretVal), false);

    const listEnv = await h.server.app.inject({
      method: 'GET',
      url: `/api/v1/apps/${appId}/env`,
      headers,
    });
    assert.equal(listEnv.statusCode, 200);
    assert.equal(listEnv.json().items.length, 1);
    assert.equal(listEnv.body.includes(secretVal), false);

    // Bulk upsert separates build and runtime scopes cleanly without leaking values.
    const bulkVal = 'bulk_build_secret_ZZZ111';
    const bulkRes = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/env/bulk`,
      headers,
      payload: {
        variables: [
          {
            key: 'VITE_API_URL',
            value: 'https://api.example.com',
            environment: 'production',
            scope: 'build',
            isSecret: false,
          },
          {
            key: 'BUILD_TOKEN',
            value: bulkVal,
            environment: 'production',
            scope: 'build',
            isSecret: true,
          },
        ],
      },
    });
    assert.equal(bulkRes.statusCode, 200);
    assert.equal(bulkRes.body.includes(bulkVal), false);
    assert.equal(
      h.dbContext.repos.environments.getDecryptedEnvMap(appId, 'production', 'build').DATABASE_URL,
      undefined,
    );
    assert.equal(
      h.dbContext.repos.environments.getDecryptedEnvMap(appId, 'production', 'runtime').BUILD_TOKEN,
      undefined,
    );

    // Domains validation & transactional primary swap.
    const badDomain = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/domains`,
      headers,
      payload: { hostname: 'https://bad.example.com/path' },
    });
    assert.equal(badDomain.statusCode, 400);

    const d1 = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/domains`,
      headers,
      payload: { hostname: 'a.example.com', isPrimary: true },
    });
    assert.equal(d1.statusCode, 201);
    assert.equal(d1.json().domain.isPrimary, true);
    assert.equal(d1.json().domain.dnsStatus, 'pending');

    const d2 = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/domains`,
      headers,
      payload: { hostname: 'b.example.com', isPrimary: true },
    });
    assert.equal(d2.statusCode, 201);
    const d1After = await h.server.app.inject({
      method: 'GET',
      url: `/api/v1/domains/${d1.json().domain.id}`,
      headers,
    });
    assert.equal(d1After.json().domain.isPrimary, false);

    // Honest 501 on unimplemented deploy trigger & rollback.
    const deployRes = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/deployments`,
      headers,
      payload: { environment: 'production' },
    });
    assert.equal(deployRes.statusCode, 501);
    assert.equal(deployRes.json().error.code, 'CAPABILITY_UNAVAILABLE');

    // Startup persistence report is real and read-only; process control returns honest 501 without supervisor.
    const startupRes = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/system/startup',
      headers,
    });
    assert.equal(startupRes.statusCode, 200);
    assert.equal(startupRes.json().adapters.length, 4);

    const procsRes = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/processes',
      headers,
    });
    assert.equal(procsRes.statusCode, 501);

    const stopRes = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/stop`,
      headers,
    });
    assert.equal(stopRes.statusCode, 501);

    // Seed a deployment + log directly to test read & cancel paths.
    const dep = h.dbContext.repos.deployments.create({
      applicationId: appId,
      sourceType: 'git',
      branch: 'main',
    });
    h.dbContext.repos.buildLogs.append({
      deploymentId: dep.id,
      stream: 'stdout',
      line: 'Starting build with token ghp_1234567890abcdefghijklmnopqrstuvwx',
    });

    const depLogs = await h.server.app.inject({
      method: 'GET',
      url: `/api/v1/deployments/${dep.id}/logs`,
      headers,
    });
    assert.equal(depLogs.statusCode, 200);
    assert.equal(depLogs.body.includes('ghp_1234567890'), false);

    const cancelRes = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/deployments/${dep.id}/cancel`,
      headers,
    });
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.json().state, 'CANCELLED');

    // Settings: encrypted values are redacted; reserved keys rejected.
    const badSetting = await h.server.app.inject({
      method: 'PUT',
      url: '/api/v1/settings/master_key',
      headers,
      payload: { value: 'nope' },
    });
    assert.equal(badSetting.statusCode, 400);

    const encSetting = await h.server.app.inject({
      method: 'PUT',
      url: '/api/v1/settings/smtp.password',
      headers,
      payload: { value: 'secret-smtp-pass', encrypted: true },
    });
    assert.equal(encSetting.statusCode, 200);

    const settingsList = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/settings',
      headers,
    });
    assert.equal(settingsList.statusCode, 200);
    assert.equal(settingsList.body.includes('secret-smtp-pass'), false);
    assert.equal(settingsList.json().items[0].valueRedacted, true);

    // Audit log contains zero secret values.
    const audit = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/audit?limit=100',
      headers,
    });
    assert.equal(audit.statusCode, 200);
    assert.equal(audit.body.includes(secretVal), false);
    assert.equal(audit.body.includes('secret-smtp-pass'), false);
    assert.equal(audit.body.includes('CorrectHorseBatteryStaple!1'), false);
  });

  it('enforces authenticated WebSocket upgrades, CSWSH Origin, channel RBAC, redaction, and live revocation', async () => {
    const h = await createTestHarness({ wsSessionCheckIntervalMs: 100 });
    const { body: ownerBody, cookies: ownerCookies } = await setupOwner(h);
    const ownerHeaders = {
      cookie: cookieHeader(ownerCookies),
      'x-csrf-token': ownerBody.csrfToken,
    };

    // Create a read_only user token.
    const viewerRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: ownerHeaders,
      payload: {
        email: 'ws-viewer@example.test',
        displayName: 'WS Viewer',
        password: 'ViewerPassword!123',
        role: 'read_only',
      },
    });
    assert.equal(viewerRes.statusCode, 201);

    const ownerTokRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: ownerHeaders,
      payload: { label: 'ws-owner', expiresInDays: 7 },
    });
    const ownerToken = ownerTokRes.json().token as string;
    const ownerTokenSessionId = ownerTokRes.json().session.id as string;

    const viewerLogin = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ws-viewer@example.test', password: 'ViewerPassword!123' },
    });
    const viewerCookies = extractCookies(viewerLogin.headers['set-cookie']);

    const addr = await h.server.app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = addr.replace(/^http:/, 'ws:') + '/api/v1/ws';

    // Unauthenticated upgrade rejected with 401.
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.on('unexpected-response', (_req, res) => {
        try {
          assert.equal(res.statusCode, 401);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      ws.on('open', () => reject(new Error('Unauthenticated WS should not open')));
    });

    // Query-string token must be rejected.
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?token=${ownerToken}`);
      ws.on('unexpected-response', (_req, res) => {
        try {
          assert.equal(res.statusCode, 401);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      ws.on('open', () => reject(new Error('Query-string token WS should not open')));
    });

    // Bad Origin on cookie upgrade rejected with 403 (CSWSH defense).
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: {
          cookie: cookieHeader(viewerCookies),
          origin: 'https://evil.example.org',
        },
      });
      ws.on('unexpected-response', (_req, res) => {
        try {
          assert.equal(res.statusCode, 403);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      ws.on('open', () => reject(new Error('Cross-origin cookie WS should not open')));
    });

    // Viewer cannot subscribe to audit.recorded, but receives redacted deployment.log.
    const viewerWs = new WebSocket(wsUrl, {
      headers: {
        cookie: cookieHeader(viewerCookies),
        origin: 'https://panel.example.test',
      },
    });
    const viewerMsgs: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve) => {
      viewerWs.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        viewerMsgs.push(msg);
        if (msg.type === 'ready') resolve();
      });
    });

    viewerWs.send(JSON.stringify({ type: 'subscribe', channel: 'audit.recorded' }));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    assert.ok(
      viewerMsgs.some((m) => m.type === 'error' && m.code === 'AUTHORIZATION_DENIED'),
      `expected AUTHORIZATION_DENIED, got ${JSON.stringify(viewerMsgs)}`,
    );

    viewerWs.send(
      JSON.stringify({
        type: 'subscribe',
        channel: 'deployment.log',
        filter: { deploymentId: 'dep-1' },
      }),
    );
    viewerWs.send(JSON.stringify({ type: 'ping' }));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    h.eventBus.emit('deployment.log', {
      deploymentId: 'dep-other',
      appId: 'app-1',
      stream: 'stdout',
      line: 'should be filtered out',
      timestamp: new Date(h.clockMs).toISOString(),
    });
    h.eventBus.emit('deployment.log', {
      deploymentId: 'dep-1',
      appId: 'app-1',
      stream: 'stdout',
      line: 'API key sk-live-1234567890abcdefghijklmnop ready',
      timestamp: new Date(h.clockMs).toISOString(),
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    const logEvents = viewerMsgs.filter((m) => m.type === 'event' && m.channel === 'deployment.log');
    assert.equal(logEvents.length, 1);
    assert.equal(JSON.stringify(logEvents[0]).includes('sk-live-1234567890'), false);
    assert.ok(viewerMsgs.some((m) => m.type === 'pong'));
    viewerWs.close();

    // Revoking session forcibly closes active Bearer WS connection.
    const ownerWs = new WebSocket(wsUrl, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    await new Promise<void>((resolve) => {
      ownerWs.on('message', (data) => {
        if (JSON.parse(data.toString()).type === 'ready') resolve();
      });
    });

    const closeCodePromise = new Promise<number>((resolve) => {
      ownerWs.on('close', (code) => resolve(code));
    });
    h.dbContext.repos.sessions.revokeById(ownerTokenSessionId);
    const closeCode = await closeCodePromise;
    assert.equal(closeCode, 4401);
  });

  it('serves Part 5 runtime, build-cache, and per-app detect routes with strict RBAC', async () => {
    const h = await createTestHarness();
    const { body: ownerBody, cookies: ownerCookies } = await setupOwner(h);
    const ownerHeaders = { cookie: cookieHeader(ownerCookies), 'x-csrf-token': ownerBody.csrfToken };

    // Create a read_only viewer.
    const viewerCreate = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: ownerHeaders,
      payload: {
        email: 'rt-viewer@example.test',
        displayName: 'Viewer',
        password: 'ViewerPassword!123',
        role: 'read_only',
      },
    });
    assert.equal(viewerCreate.statusCode, 201);
    const viewerLogin = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'rt-viewer@example.test', password: 'ViewerPassword!123' },
    });
    const viewerHeaders = {
      cookie: cookieHeader(extractCookies(viewerLogin.headers['set-cookie'])),
      'x-csrf-token': viewerLogin.json().csrfToken as string,
    };

    // Health details reports runtimeManager and buildCache as AVAILABLE.
    const healthRes = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/health/details',
      headers: ownerHeaders,
    });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.json().capabilities.runtimeManager, 'AVAILABLE');
    assert.equal(healthRes.json().capabilities.buildCache, 'AVAILABLE');

    // System probe returns real host platform and tools.
    const sysRes = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/runtimes/system',
      headers: viewerHeaders,
    });
    assert.equal(sysRes.statusCode, 200);
    assert.equal(sysRes.json().tools.node.available, true);

    // Viewer can read runtimes/cache, but cannot install/remove/prune.
    assert.equal(
      (await h.server.app.inject({ method: 'GET', url: '/api/v1/runtimes', headers: viewerHeaders })).statusCode,
      200,
    );
    assert.equal(
      (
        await h.server.app.inject({
          method: 'POST',
          url: '/api/v1/runtimes/install',
          headers: viewerHeaders,
          payload: { runtimeName: 'node', version: '22.14.0' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await h.server.app.inject({
          method: 'POST',
          url: '/api/v1/build-cache/prune',
          headers: viewerHeaders,
          payload: { keepCount: 0 },
        })
      ).statusCode,
      403,
    );

    // Owner can inspect and prune build cache.
    const cacheRes = await h.server.app.inject({
      method: 'GET',
      url: '/api/v1/build-cache',
      headers: ownerHeaders,
    });
    assert.equal(cacheRes.statusCode, 200);
    assert.equal(cacheRes.json().entryCount, 0);

    const pruneRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/build-cache/prune',
      headers: ownerHeaders,
    });
    assert.equal(pruneRes.statusCode, 200);

    // Project + App + detect route (404 before source exists, 200 once source exists).
    const projRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: ownerHeaders,
      payload: { slug: 'det-proj', name: 'Detect Project' },
    });
    assert.equal(projRes.statusCode, 201);
    const projectId = projRes.json().project.id as string;
    const appRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: ownerHeaders,
      payload: { projectId, slug: 'det-app', name: 'Detect App', type: 'static' },
    });
    assert.equal(appRes.statusCode, 201);
    const appId = appRes.json().application.id as string;

    const missingSrc = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/detect`,
      headers: ownerHeaders,
    });
    assert.equal(missingSrc.statusCode, 404);

    const appPaths = ensureAppDirectories(h.homeDir, appId);
    fs.writeFileSync(
      path.join(appPaths.source, 'package.json'),
      JSON.stringify({ scripts: { build: 'vite build' }, devDependencies: { vite: '^6.0.0' } }),
    );
    fs.writeFileSync(path.join(appPaths.source, 'package-lock.json'), '{}');

    const detRes = await h.server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/detect`,
      headers: ownerHeaders,
    });
    assert.equal(detRes.statusCode, 200);
    assert.equal(detRes.json().framework, 'vite');
    assert.equal(detRes.json().packageManager, 'npm');

    // Deleting a runtime referenced by an application returns 409 Conflict.
    const rt = h.dbContext.repos.runtimes.create({
      runtimeName: 'node',
      version: '22.14.0',
      arch: process.arch,
      installPath: path.join(h.homeDir, 'runtimes', 'node', `22.14.0-${process.arch}`),
      status: 'ready',
    });
    h.dbContext.repos.applications.update(appId, { runtimeId: rt.id });
    const delRef = await h.server.app.inject({
      method: 'DELETE',
      url: `/api/v1/runtimes/${rt.id}`,
      headers: ownerHeaders,
    });
    assert.equal(delRef.statusCode, 409);

    // Unpin and delete succeeds cleanly.
    h.dbContext.repos.applications.update(appId, { runtimeId: null });
    const delOk = await h.server.app.inject({
      method: 'DELETE',
      url: `/api/v1/runtimes/${rt.id}`,
      headers: ownerHeaders,
    });
    assert.equal(delOk.statusCode, 200);
  });

  it('wires Part 6 DeploymentEngine routes for releases, retry, rollback, and health capability', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meowdeploy-srv-dep-'));
    const paths = ensurePlatformDirectories(homeDir);
    const config = loadPlatformConfig({
      overrides: {
        homeDir,
        server: { host: '127.0.0.1', port: 4199, rateLimitMax: 500, authRateLimitMax: 50 },
      },
    });
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const logger = createLogger({ level: 'error', buffer: new BoundedLogBuffer(200) });
    const keyManager = FileKeyManager.load({
      filePath: path.join(paths.encryption, 'keyring.json'),
      allowCreate: true,
    });
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    const engine = new DeploymentEngine({
      homeDir,
      dbContext,
      eventBus,
      logger,
    });
    const server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      deploymentExecutor: engine,
    });

    try {
      const setup = await server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          email: 'dep-owner@example.test',
          displayName: 'Owner',
          password: 'CorrectHorseBatteryStaple!1',
        },
      });
      assert.equal(setup.statusCode, 201);
      const headers = {
        cookie: cookieHeader(extractCookies(setup.headers['set-cookie'])),
        'x-csrf-token': setup.json().csrfToken as string,
      };

      // Health details now reports deploymentEngine as AVAILABLE.
      const hd = await server.app.inject({
        method: 'GET',
        url: '/api/v1/health/details',
        headers,
      });
      assert.equal(hd.statusCode, 200);
      assert.equal(hd.json().capabilities.deploymentEngine, 'AVAILABLE');

      const proj = await server.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers,
        payload: { slug: 'srv-dep-proj', name: 'Deploy Proj' },
      });
      const appRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/apps',
        headers,
        payload: {
          projectId: proj.json().project.id,
          slug: 'static-app',
          name: 'Static App',
          type: 'static',
        },
      });
      const appId = appRes.json().application.id as string;

      // Triggering with no connected repository returns 400 (not 501).
      const noRepo = await server.app.inject({
        method: 'POST',
        url: `/api/v1/apps/${appId}/deployments`,
        headers,
        payload: { environment: 'production' },
      });
      assert.equal(noRepo.statusCode, 400);

      // Deploy a real local static site via engine and verify releases/rollback APIs!
      const localSrc = path.join(homeDir, 'local-site');
      fs.mkdirSync(localSrc, { recursive: true });
      fs.writeFileSync(path.join(localSrc, 'index.html'), '<h1>v1</h1>');
      const d1 = await engine.triggerDeployment({ applicationId: appId, localSourceDir: localSrc });
      await engine.waitForIdle(d1.deploymentId);

      const rels = await server.app.inject({
        method: 'GET',
        url: `/api/v1/apps/${appId}/releases`,
        headers,
      });
      assert.equal(rels.statusCode, 200);
      assert.equal(rels.json().items.length, 1);
      assert.equal(rels.json().items[0].isCurrent, true);
      assert.equal(rels.json().items[0].canRollback, true);

      // Trigger rollback over HTTP -> 202 and completes READY.
      const rbRes = await server.app.inject({
        method: 'POST',
        url: `/api/v1/deployments/${d1.deploymentId}/rollback`,
        headers,
      });
      assert.equal(rbRes.statusCode, 202);
      await engine.waitForIdle(rbRes.json().deploymentId);
      assert.equal(
        dbContext.repos.deployments.findById(rbRes.json().deploymentId)?.state,
        'READY',
      );
    } finally {
      await engine.shutdown();
      await server.close();
      eventBus.removeAllListeners();
      dbContext.close();
      logger.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
