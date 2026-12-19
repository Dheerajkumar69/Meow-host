import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDatabaseContext, type DatabaseContext } from '@meowdeploy/database';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { FileKeyManager } from '@meowdeploy/security';
import {
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer, type ServerInstance } from '../app.js';

function extractCookie(setCookieHeader: string | string[] | undefined, name: string): string | null {
  if (!setCookieHeader) return null;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const item of list) {
    if (item.startsWith(`${name}=`)) {
      return item.split(';')[0]!.slice(name.length + 1);
    }
  }
  return null;
}

describe('apps/server — Part 9 repository API & SPA serving', () => {
  let tmpDir: string;
  let distDir: string;
  let outsideSecretPath: string;
  let dbContext: DatabaseContext;
  let server: ServerInstance;
  let sessionCookie: string;
  let csrfToken: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meow-part9-test-'));
    distDir = path.join(tmpDir, 'dashboard-dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body><div id="root">MeowDeploy SPA</div></body></html>',
    );
    fs.writeFileSync(
      path.join(distDir, 'assets', 'app-abc123.js'),
      'console.log("dashboard");',
    );
    fs.writeFileSync(path.join(distDir, '.env'), 'SECRET=nope');
    outsideSecretPath = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(outsideSecretPath, 'TOP_SECRET');
    fs.symlinkSync(outsideSecretPath, path.join(distDir, 'leak.txt'));

    const config = loadPlatformConfig({
      env: {
        MEOWDEPLOY_HOME: path.join(tmpDir, 'home'),
        MEOWDEPLOY_PORT: '4211',
        MEOWDEPLOY_INGRESS_PORT: '8211',
      },
    });
    const keyManager = FileKeyManager.load({
      filePath: path.join(tmpDir, 'keyring.json'),
      allowCreate: true,
    });
    dbContext = await createDatabaseContext({
      dbPath: path.join(tmpDir, 'platform.sqlite'),
      keyManager,
      backupDir: path.join(tmpDir, 'backups'),
      backupBaseDir: tmpDir,
    });

    const logger = createLogger({
      level: 'error',
      component: 'test',
      buffer: new BoundedLogBuffer(200),
      sinks: [],
    });
    const eventBus = new TypedEventBus<PlatformEventMap>();

    server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      dashboardDistDir: distDir,
    });

    const setupRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'strong-password-123',
      },
    });
    assert.equal(setupRes.statusCode, 201);
    const mdSession = extractCookie(setupRes.headers['set-cookie'], 'md_session');
    assert.ok(mdSession);
    sessionCookie = `md_session=${mdSession}`;
    csrfToken = (setupRes.json() as { csrfToken: string }).csrfToken;
  });

  afterEach(async () => {
    await server.close();
    dbContext.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('manages application Git repositories with CSRF, SSRF blocking, and audit logs', async () => {
    const projRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken },
      payload: { slug: 'demo', name: 'Demo', defaultEnvironment: 'production' },
    });
    assert.equal(projRes.statusCode, 201);
    const projectId = (projRes.json() as { project: { id: string } }).project.id;

    const appRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken },
      payload: { projectId, slug: 'api', name: 'API', type: 'server' },
    });
    assert.equal(appRes.statusCode, 201);
    const appId = (appRes.json() as { application: { id: string } }).application.id;

    // Missing repository returns null cleanly.
    const emptyGet = await server.app.inject({
      method: 'GET',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { cookie: sessionCookie },
    });
    assert.equal(emptyGet.statusCode, 200);
    assert.equal((emptyGet.json() as { repository: unknown }).repository, null);

    // CSRF is enforced on PUT.
    const noCsrf = await server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { cookie: sessionCookie },
      payload: {
        remoteUrl: 'https://github.com/octocat/hello-world.git',
        defaultBranch: 'main',
      },
    });
    assert.equal(noCsrf.statusCode, 403);

    // Block unsafe schemes, credentials-in-URL, and loopback/metadata SSRF.
    for (const badUrl of [
      'file:///etc/passwd',
      'http://127.0.0.1:8080/repo.git',
      'https://169.254.169.254/latest/meta-data/',
      'https://user:pass@github.com/octocat/hello-world.git',
    ]) {
      const badRes = await server.app.inject({
        method: 'PUT',
        url: `/api/v1/apps/${appId}/repository`,
        headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken },
        payload: { remoteUrl: badUrl, defaultBranch: 'main' },
      });
      assert.ok(badRes.statusCode >= 400 && badRes.statusCode < 500, `Expected 4xx for ${badUrl}`);
    }

    // Valid HTTPS Git URL with public IP check bypassed? Note: validateGitRemoteUrl resolves real DNS;
    // use a real literal public documentation IP only if needed or skip DNS when offline.
    // Verify invalid branch ref is rejected before upsert.
    const badBranch = await server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken },
      payload: {
        remoteUrl: 'https://93.184.216.34/org/repo.git',
        defaultBranch: '--upload-pack=evil',
      },
    });
    assert.ok(badBranch.statusCode >= 400 && badBranch.statusCode < 500);

    // Connect valid repository using a literal public IP so test works offline deterministically.
    const saveRes = await server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken },
      payload: {
        remoteUrl: 'https://93.184.216.34/org/hello-world.git',
        defaultBranch: 'main',
        autoDeploy: true,
      },
    });
    assert.equal(saveRes.statusCode, 200);
    const savedRepo = (saveRes.json() as {
      repository: { provider: string; defaultBranch: string; autoDeploy: boolean; hasWebhookSecret: boolean };
    }).repository;
    assert.equal(savedRepo.provider, 'generic');
    assert.equal(savedRepo.defaultBranch, 'main');
    assert.equal(savedRepo.autoDeploy, true);
    assert.equal(savedRepo.hasWebhookSecret, false);

    // Confirm audit trail captured update.
    const audit = dbContext.repos.auditLogs.list({ page: 1, limit: 20 });
    assert.ok(audit.items.some((entry) => entry.action === 'app.repository_updated'));

    // Disconnect repository cleanly.
    const delRes = await server.app.inject({
      method: 'DELETE',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken },
    });
    assert.equal(delRes.statusCode, 200);

    const afterDel = await server.app.inject({
      method: 'GET',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { cookie: sessionCookie },
    });
    assert.equal((afterDel.json() as { repository: unknown }).repository, null);

    // Missing app returns 404.
    const missingApp = await server.app.inject({
      method: 'GET',
      url: '/api/v1/apps/app_missing/repository',
      headers: { cookie: sessionCookie },
    });
    assert.equal(missingApp.statusCode, 404);
  });

  it('serves dashboard SPA with strict CSP and blocks traversal, dotfiles, and symlink escapes', async () => {
    const rootRes = await server.app.inject({ method: 'GET', url: '/' });
    assert.equal(rootRes.statusCode, 200);
    assert.match(rootRes.body, /MeowDeploy SPA/);
    assert.equal(rootRes.headers['cache-control'], 'no-cache');
    assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');

    const csp = String(rootRes.headers['content-security-policy'] ?? '');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /style-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.doesNotMatch(csp, /unsafe-eval/);

    // Client-side route falls back to index.html.
    const spaRes = await server.app.inject({ method: 'GET', url: '/deployments/dep_123' });
    assert.equal(spaRes.statusCode, 200);
    assert.match(spaRes.body, /MeowDeploy SPA/);

    // Hashed asset receives immutable cache header.
    const assetRes = await server.app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    assert.equal(assetRes.statusCode, 200);
    assert.match(String(assetRes.headers['cache-control']), /immutable/);

    // Missing asset returns 404 JSON instead of HTML fallback.
    const missingAsset = await server.app.inject({ method: 'GET', url: '/assets/missing.js' });
    assert.equal(missingAsset.statusCode, 404);

    // Unknown API path stays JSON 404.
    const missingApi = await server.app.inject({ method: 'GET', url: '/api/v1/nope' });
    assert.equal(missingApi.statusCode, 404);
    assert.equal((missingApi.json() as { error: { code: string } }).error.code, 'NOT_FOUND');

    // Dotfiles, traversal, and symlink escapes are blocked.
    const dotfile = await server.app.inject({ method: 'GET', url: '/.env' });
    assert.equal(dotfile.statusCode, 400);

    const traversal = await server.app.inject({ method: 'GET', url: '/%2e%2e/outside.txt' });
    assert.ok(traversal.statusCode === 400 || traversal.statusCode === 404);
    assert.doesNotMatch(traversal.body, /TOP_SECRET/);

    const symlink = await server.app.inject({ method: 'GET', url: '/leak.txt' });
    assert.equal(symlink.statusCode, 404);
    assert.doesNotMatch(symlink.body, /TOP_SECRET/);
  });
});
