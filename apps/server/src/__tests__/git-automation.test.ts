import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext, type DatabaseContext } from '@meowdeploy/database';
import { createLogger, BoundedLogBuffer } from '@meowdeploy/logging';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer, type ServerInstance } from '../app.js';
import type { DeploymentExecutorPort } from '../context.js';
import { GitAutomationService } from '../services/git-automation.js';

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-part11-server-'));
}

function hmacHeader(rawBody: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

describe('Part 11 Git Automation, Webhooks & Previews API', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupHarness(options?: {
    gitFetchImpl?: typeof fetch;
  }): Promise<{
    server: ServerInstance;
    dbContext: DatabaseContext;
    triggered: Array<Record<string, unknown>>;
    cleanedUp: Array<{ appId: string; prNumber: number }>;
    ownerToken: string;
    devToken: string;
    dev2Token: string;
    roToken: string;
    appId: string;
    secret: string;
    webhookPath: string;
    repoId: string;
  }> {
    const tmpDir = makeTmpDir();
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const config = loadPlatformConfig({
      overrides: {
        homeDir: tmpDir,
        server: { port: 4210, rateLimitMax: 500 },
        ingress: { port: 8110 },
        git: { webhookRateLimitMaxPerMinute: 10 },
      },
    });
    const keyManager = new StaticKeyManager(Buffer.alloc(32, 9));
    const dbContext = await createDatabaseContext({ dbPath: ':memory:', keyManager });
    cleanups.push(() => dbContext.close());

    const logger = createLogger({ level: 'error', component: 'test', buffer: new BoundedLogBuffer(200) });
    const eventBus = new TypedEventBus<PlatformEventMap>();

    const triggered: Array<Record<string, unknown>> = [];
    const cleanedUp: Array<{ appId: string; prNumber: number }> = [];

    const deploymentExecutor: DeploymentExecutorPort = {
      async triggerDeployment(input) {
        triggered.push({ ...input });
        const dep = dbContext.repos.deployments.create({
          applicationId: input.applicationId,
          environment: input.environment,
          sourceType: input.sourceType ?? 'git',
          branch: input.branch ?? null,
          commitSha: input.commitSha ?? null,
          commitMessage: input.commitMessage ?? null,
          authorName: input.authorName ?? null,
          prNumber: input.prNumber ?? null,
          triggeredBy: input.triggeredBy,
        });
        if (input.environment === 'preview' && input.prNumber) {
          dbContext.repos.previews.upsert({
            applicationId: input.applicationId,
            prNumber: input.prNumber,
            branch: input.branch ?? `pr-${input.prNumber}`,
            commitSha: input.commitSha ?? null,
            title: input.previewTitle ?? null,
            htmlUrl: input.previewHtmlUrl ?? null,
            deploymentId: dep.id,
            releaseId: dep.releaseId,
            status: 'building',
          });
        }
        return { deploymentId: dep.id, releaseId: dep.releaseId, state: 'QUEUED' };
      },
      async rollbackDeployment() {
        return { deploymentId: 'dep_rb', releaseId: 'rel_rb', state: 'QUEUED' };
      },
      async cancelDeployment({ deploymentId }) {
        return { deploymentId, state: 'CANCELLED' };
      },
      async cleanupPreview(applicationId, prNumber) {
        cleanedUp.push({ appId: applicationId, prNumber });
        const existing = dbContext.repos.previews.findByAppAndPr(applicationId, prNumber);
        if (existing) {
          dbContext.repos.previews.markStatus(existing.id, 'closed', {
            domainId: null,
            hostname: null,
            internalPort: null,
            releaseId: null,
          });
        }
        return { cleaned: true, processStopped: true, releaseRemoved: true };
      },
    };

    const gitAutomation = new GitAutomationService({
      dbContext,
      eventBus,
      logger,
      cleanupPreviewExecutor: (appId, prNumber) => deploymentExecutor.cleanupPreview!(appId, prNumber),
      ...(options?.gitFetchImpl ? { fetchImpl: options.gitFetchImpl } : {}),
      dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const server = await createServer({
      config,
      dbContext,
      keyManager,
      logger,
      eventBus,
      deploymentExecutor,
      gitAutomation,
      ...(options?.gitFetchImpl ? { gitFetchImpl: options.gitFetchImpl } : {}),
      gitDnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    cleanups.push(() => server.close());

    // First-run owner setup
    const setupRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        email: 'owner@example.com',
        displayName: 'Owner',
        password: 'StrongPassword!1234',
      },
    });
    assert.equal(setupRes.statusCode, 201);
    const ownerCookie = setupRes.headers['set-cookie'];
    const ownerCsrf = setupRes.json().csrfToken as string;

    const createBearerToken = async (cookieHeader: string | string[] | undefined, csrf: string) => {
      const tokRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/tokens',
        headers: {
          cookie: Array.isArray(cookieHeader) ? cookieHeader[0]! : cookieHeader!,
          'x-csrf-token': csrf,
        },
        payload: { label: 'test-token', expiresInDays: 7 },
      });
      assert.equal(tokRes.statusCode, 201);
      return tokRes.json().token as string;
    };

    const ownerToken = await createBearerToken(ownerCookie, ownerCsrf);

    const createUserAndToken = async (email: string, role: 'developer' | 'read_only') => {
      const uRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/users',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { email, displayName: email, password: 'StrongPassword!1234', role },
      });
      assert.equal(uRes.statusCode, 201);
      const loginRes = await server.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: 'StrongPassword!1234' },
      });
      assert.equal(loginRes.statusCode, 200);
      return createBearerToken(loginRes.headers['set-cookie'], loginRes.json().csrfToken);
    };

    const devToken = await createUserAndToken('dev1@example.com', 'developer');
    const dev2Token = await createUserAndToken('dev2@example.com', 'developer');
    const roToken = await createUserAndToken('ro@example.com', 'read_only');

    const projRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { slug: 'demo', name: 'Demo', defaultEnvironment: 'production' },
    });
    assert.equal(projRes.statusCode, 201);

    const appRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/apps',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { projectId: projRes.json().project.id, slug: 'web', name: 'Web', type: 'static' },
    });
    assert.equal(appRes.statusCode, 201);
    const appId = appRes.json().application.id as string;

    const repoRes = await server.app.inject({
      method: 'PUT',
      url: `/api/v1/apps/${appId}/repository`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        remoteUrl: 'https://github.com/octocat/web.git',
        defaultBranch: 'main',
        autoDeploy: true,
        previewEnabled: true,
        previewBaseDomain: 'preview.example.com',
      },
    });
    assert.equal(repoRes.statusCode, 200);
    const repo = repoRes.json().repository;

    const rotRes = await server.app.inject({
      method: 'POST',
      url: `/api/v1/apps/${appId}/repository/webhook/rotate-secret`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(rotRes.statusCode, 200);

    return {
      server,
      dbContext,
      triggered,
      cleanedUp,
      ownerToken,
      devToken,
      dev2Token,
      roToken,
      appId,
      secret: rotRes.json().webhookSecret as string,
      webhookPath: rotRes.json().webhookPath as string,
      repoId: repo.id as string,
    };
  }

  it('enforces raw-body HMAC, replay protection, repo identity cross-check, dedupe, and PR preview lifecycle', async () => {
    const h = await setupHarness();

    // 1. Invalid signature rejected (401)
    const badBody = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }));
    const badRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'del-bad',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      payload: badBody,
    });
    assert.equal(badRes.statusCode, 401);
    assert.equal(h.triggered.length, 0);

    // 2. Repository identity mismatch rejected (403) even with VALID signature
    const mismatchBody = Buffer.from(
      JSON.stringify({
        ref: 'refs/heads/main',
        after: '1111111111111111111111111111111111111111',
        repository: { full_name: 'attacker/web' },
      }),
    );
    const mismatchRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'del-mismatch',
        'x-hub-signature-256': hmacHeader(mismatchBody, h.secret),
      },
      payload: mismatchBody,
    });
    assert.equal(mismatchRes.statusCode, 403);
    assert.equal(h.triggered.length, 0);

    // 3. Valid push with whitespace-heavy JSON (tests raw-body signing!)
    const pushBody = Buffer.from(
      `{\n  "ref": "refs/heads/main",\n  "after": "2222222222222222222222222222222222222222",\n  "repository": { "full_name": "octocat/web" },\n  "head_commit": { "id": "2222222222222222222222222222222222222222", "message": "ship", "author": { "name": "Octo" } }\n}`,
    );
    const pushRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'del-push-1',
        'x-hub-signature-256': hmacHeader(pushBody, h.secret),
      },
      payload: pushBody,
    });
    assert.equal(pushRes.statusCode, 202);
    assert.equal(h.triggered.length, 1);
    assert.equal(h.triggered[0]!.environment, 'production');

    // 4. Replay of same delivery ID returns duplicate without re-deploying
    const replayRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'del-push-1',
        'x-hub-signature-256': hmacHeader(pushBody, h.secret),
      },
      payload: pushBody,
    });
    assert.equal(replayRes.statusCode, 200);
    assert.equal(replayRes.json().status, 'duplicate');
    assert.equal(h.triggered.length, 1);

    // 5. Same commit with new delivery ID is deduplicated
    const dupCommitRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-github-delivery': 'del-push-2',
        'x-hub-signature-256': hmacHeader(pushBody, h.secret),
      },
      payload: pushBody,
    });
    assert.equal(dupCommitRes.statusCode, 200);
    assert.equal(dupCommitRes.json().status, 'duplicate');
    assert.equal(h.triggered.length, 1);

    // 6. Fork PR is blocked safely in shared-user mode
    const forkPrBody = Buffer.from(
      JSON.stringify({
        action: 'opened',
        number: 7,
        repository: { full_name: 'octocat/web' },
        pull_request: {
          number: 7,
          title: 'Fork PR',
          head: { ref: 'fork-branch', sha: '3333333333333333333333333333333333333333', repo: { full_name: 'stranger/web' } },
          base: { ref: 'main', repo: { full_name: 'octocat/web' } },
        },
      }),
    );
    const forkRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-pr-fork',
        'x-hub-signature-256': hmacHeader(forkPrBody, h.secret),
      },
      payload: forkPrBody,
    });
    assert.equal(forkRes.statusCode, 200);
    assert.equal(forkRes.json().status, 'ignored');
    assert.equal(h.triggered.length, 1);

    // 7. Same-repo PR opened triggers isolated preview, then PR closed cleans it up
    const prOpenBody = Buffer.from(
      JSON.stringify({
        action: 'opened',
        number: 42,
        repository: { full_name: 'octocat/web' },
        pull_request: {
          number: 42,
          title: 'Add navbar',
          html_url: 'https://github.com/octocat/web/pull/42',
          head: { ref: 'feat/nav', sha: '4444444444444444444444444444444444444444', repo: { full_name: 'octocat/web' } },
          base: { ref: 'main', repo: { full_name: 'octocat/web' } },
        },
      }),
    );
    const prOpenRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-pr-open',
        'x-hub-signature-256': hmacHeader(prOpenBody, h.secret),
      },
      payload: prOpenBody,
    });
    assert.equal(prOpenRes.statusCode, 202);
    assert.equal(h.triggered.length, 2);
    assert.equal(h.triggered[1]!.environment, 'preview');
    assert.equal(h.triggered[1]!.prNumber, 42);

    const prCloseBody = Buffer.from(
      JSON.stringify({
        action: 'closed',
        number: 42,
        repository: { full_name: 'octocat/web' },
        pull_request: {
          number: 42,
          head: { ref: 'feat/nav', repo: { full_name: 'octocat/web' } },
          base: { ref: 'main', repo: { full_name: 'octocat/web' } },
        },
      }),
    );
    const prCloseRes = await h.server.app.inject({
      method: 'POST',
      url: h.webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-pr-close',
        'x-hub-signature-256': hmacHeader(prCloseBody, h.secret),
      },
      payload: prCloseBody,
    });
    assert.equal(prCloseRes.statusCode, 200);
    assert.equal(h.cleanedUp.length, 1);
    assert.equal(h.cleanedUp[0]!.prNumber, 42);
  });

  it('enforces RBAC on Git credentials and never leaks secrets', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'devbot', name: 'Bot' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const h = await setupHarness({ gitFetchImpl: mockFetch });
    const rawSecret = 'ghp_SUPER_SECRET_TOKEN_VALUE_987654';

    // read_only cannot create credentials
    const roCreate = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/git/credentials',
      headers: { authorization: `Bearer ${h.roToken}` },
      payload: { provider: 'github', label: 'RO', secret: rawSecret },
    });
    assert.equal(roCreate.statusCode, 403);

    // developer1 can create verified credential; secret must never appear in response
    const createRes = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/git/credentials',
      headers: { authorization: `Bearer ${h.devToken}` },
      payload: { provider: 'github', label: 'Dev1 PAT', secret: rawSecret, verify: true },
    });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.payload.includes(rawSecret), false);
    const credId = createRes.json().credential.id as string;

    // developer2 cannot delete developer1's credential
    const otherDel = await h.server.app.inject({
      method: 'DELETE',
      url: `/api/v1/git/credentials/${credId}`,
      headers: { authorization: `Bearer ${h.dev2Token}` },
    });
    assert.equal(otherDel.statusCode, 403);

    // developer1 can delete their own credential
    const ownDel = await h.server.app.inject({
      method: 'DELETE',
      url: `/api/v1/git/credentials/${credId}`,
      headers: { authorization: `Bearer ${h.devToken}` },
    });
    assert.equal(ownDel.statusCode, 200);
  });
});
