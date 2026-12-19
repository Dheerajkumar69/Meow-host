import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  BitbucketProviderAdapter,
  constantTimeStringEqual,
  GitHubProviderAdapter,
  GitLabProviderAdapter,
  isMatchingRepositoryIdentity,
  validateApiBaseUrl,
  verifyHmacSha256Signature,
} from '../providers/index.js';

function signSha256(body: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

function mockJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Webhook signature & identity security helpers', () => {
  it('accepts valid HMAC-SHA256 signatures and rejects tampered, wrong-length, or missing ones', () => {
    const body = Buffer.from('{"ref":"refs/heads/main"}');
    const secret = 'super-secret-webhook-key';
    const validSig = signSha256(body, secret);

    assert.deepEqual(verifyHmacSha256Signature(body, validSig, secret), { valid: true });
    assert.equal(verifyHmacSha256Signature(Buffer.from('{"ref":"refs/heads/evil"}'), validSig, secret).valid, false);
    assert.equal(verifyHmacSha256Signature(body, `${validSig.slice(0, -2)}00`, secret).valid, false);
    assert.equal(verifyHmacSha256Signature(body, 'sha256=deadbeef', secret).valid, false);
    assert.equal(verifyHmacSha256Signature(body, undefined, secret).valid, false);
    assert.equal(verifyHmacSha256Signature(body, validSig, '').valid, false);
    assert.equal(verifyHmacSha256Signature(body, validSig.replace('sha256=', ''), secret).valid, false);
  });

  it('compares tokens in constant time without leaking length', () => {
    assert.equal(constantTimeStringEqual('abc123', 'abc123'), true);
    assert.equal(constantTimeStringEqual('abc123', 'abc124'), false);
    assert.equal(constantTimeStringEqual('short', 'much-longer-token'), false);
  });

  it('cross-checks repository identity case-insensitively and fails closed when missing', () => {
    assert.equal(
      isMatchingRepositoryIdentity(
        { owner: 'OctoCat', name: 'Hello-World' },
        { owner: 'octocat', name: 'hello-world', fullName: 'octocat/hello-world' },
      ),
      true,
    );
    assert.equal(
      isMatchingRepositoryIdentity(
        { owner: 'octocat', name: 'hello-world' },
        { owner: 'evil', name: 'hello-world', fullName: 'evil/hello-world' },
      ),
      false,
    );
    assert.equal(
      isMatchingRepositoryIdentity(
        { owner: null, name: 'hello-world' },
        { owner: 'octocat', name: 'hello-world', fullName: 'octocat/hello-world' },
      ),
      false,
    );
  });

  it('blocks SSRF on custom provider API base URLs', async () => {
    await assert.rejects(() => validateApiBaseUrl('http://api.github.com', 'https://api.github.com'));
    await assert.rejects(() => validateApiBaseUrl('https://127.0.0.1/api/v4', 'https://gitlab.com/api/v4'));
    await assert.rejects(() => validateApiBaseUrl('https://169.254.169.254/latest', 'https://gitlab.com/api/v4'));
    const ok = await validateApiBaseUrl('https://git.example.com/api/v4/', 'https://gitlab.com/api/v4', {
      dnsResolver: publicDns,
    });
    assert.equal(ok, 'https://git.example.com/api/v4');
  });
});

describe('GitHubProviderAdapter', () => {
  const adapter = new GitHubProviderAdapter();

  it('verifies token, handles fine-grained PAT warning, lists repos & branches, and reports status', async () => {
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/user')) {
        return mockJsonResponse({ login: 'octocat', name: 'The Octocat' });
      }
      if (url.includes('/user/repos')) {
        return mockJsonResponse(
          [
            {
              id: 101,
              full_name: 'octocat/web-app',
              default_branch: 'main',
              private: true,
              clone_url: 'https://github.com/octocat/web-app.git',
              html_url: 'https://github.com/octocat/web-app',
              description: 'Demo web app',
              updated_at: '2026-12-01T00:00:00Z',
            },
          ],
          200,
          { link: '<https://api.github.com/user/repos?page=2>; rel="next"' },
        );
      }
      if (url.includes('/branches')) {
        return mockJsonResponse([{ name: 'main', commit: { sha: 'abc123def456' }, protected: true }]);
      }
      if (url.includes('/statuses/') && init?.method === 'POST') {
        const sent = JSON.parse(String(init.body));
        assert.equal(sent.state, 'success');
        return mockJsonResponse({ url: 'https://api.github.com/status/1' }, 201);
      }
      return mockJsonResponse({ message: 'not found' }, 404);
    };

    const verify = await adapter.verifyToken({ secret: 'ghp_testtoken123456' }, { fetchImpl, dnsResolver: publicDns });
    assert.equal(verify.valid, true);
    assert.equal(verify.username, 'octocat');
    assert.match(verify.warning ?? '', /fine-grained/i);

    const repos = await adapter.listRepositories({
      credential: { secret: 'ghp_testtoken123456' },
      search: 'web',
      fetchImpl,
      dnsResolver: publicDns,
    });
    assert.equal(repos.items.length, 1);
    assert.equal(repos.hasMore, true);
    assert.equal(repos.items[0]!.isPrivate, true);

    const branches = await adapter.listBranches({
      credential: { secret: 'ghp_testtoken123456' },
      owner: 'octocat',
      name: 'web-app',
      fetchImpl,
      dnsResolver: publicDns,
    });
    assert.equal(branches[0]!.name, 'main');
    assert.equal(branches[0]!.isProtected, true);

    const status = await adapter.reportCommitStatus({
      credential: { secret: 'ghp_testtoken123456' },
      owner: 'octocat',
      name: 'web-app',
      commitSha: 'abc123def4567890',
      state: 'success',
      context: 'meowdeploy/web-app',
      description: 'Live',
      fetchImpl,
      dnsResolver: publicDns,
    });
    assert.equal(status.reported, true);
  });

  it('parses push, ping, and pull_request events including fork detection', () => {
    const pushBody = Buffer.from(
      JSON.stringify({
        ref: 'refs/heads/main',
        after: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        deleted: false,
        repository: { id: 1, full_name: 'octocat/app' },
        head_commit: {
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          message: 'feat: ship it\n\nmore body',
          author: { name: 'Dev' },
        },
      }),
    );
    const pushEvent = adapter.parseWebhookEvent(pushBody, {
      'x-github-event': 'push',
      'x-github-delivery': 'del-1',
    });
    assert.equal(pushEvent.kind, 'push');
    if (pushEvent.kind === 'push') {
      assert.equal(pushEvent.branch, 'main');
      assert.equal(pushEvent.commitMessage, 'feat: ship it');
    }

    const forkPrBody = Buffer.from(
      JSON.stringify({
        action: 'opened',
        number: 42,
        repository: { id: 1, full_name: 'octocat/app' },
        pull_request: {
          number: 42,
          title: 'Untrusted fork change',
          html_url: 'https://github.com/octocat/app/pull/42',
          user: { login: 'stranger' },
          head: { ref: 'patch-1', sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', repo: { full_name: 'stranger/app' } },
          base: { ref: 'main', repo: { full_name: 'octocat/app' } },
        },
      }),
    );
    const prEvent = adapter.parseWebhookEvent(forkPrBody, {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'del-2',
    });
    assert.equal(prEvent.kind, 'pull_request');
    if (prEvent.kind === 'pull_request') {
      assert.equal(prEvent.isFork, true);
      assert.equal(prEvent.prNumber, 42);
    }
  });
});

describe('GitLabProviderAdapter', () => {
  const adapter = new GitLabProviderAdapter();

  it('verifies X-Gitlab-Token in constant time, parses MR events, and maps status states', async () => {
    const raw = Buffer.from(
      JSON.stringify({
        object_kind: 'merge_request',
        project: { id: 77, path_with_namespace: 'group/sub/web' },
        user: { username: 'alice' },
        object_attributes: {
          iid: 19,
          action: 'merge',
          source_branch: 'feat/nav',
          title: 'Improve nav',
          url: 'https://gitlab.com/group/sub/web/-/merge_requests/19',
          source_project_id: 77,
          target_project_id: 77,
          last_commit: { id: 'cccccccccccccccccccccccccccccccccccccccc' },
        },
      }),
    );

    assert.equal(
      adapter.verifyWebhookSignature(raw, { 'x-gitlab-token': 'gl-secret' }, 'gl-secret').valid,
      true,
    );
    assert.equal(
      adapter.verifyWebhookSignature(raw, { 'x-gitlab-token': 'wrong' }, 'gl-secret').valid,
      false,
    );

    const event = adapter.parseWebhookEvent(raw, {
      'x-gitlab-event': 'Merge Request Hook',
      'x-gitlab-event-uuid': 'gl-uuid-1',
    });
    assert.equal(event.kind, 'pull_request');
    if (event.kind === 'pull_request') {
      assert.equal(event.action, 'closed');
      assert.equal(event.isFork, false);
      assert.equal(event.repository.owner, 'group/sub');
    }

    let postedState = '';
    const fetchImpl: typeof fetch = async (_input, init) => {
      postedState = JSON.parse(String(init?.body)).state;
      return mockJsonResponse({ status: postedState }, 201);
    };
    const res = await adapter.reportCommitStatus({
      credential: { secret: 'glpat-secret-value' },
      owner: 'group/sub',
      name: 'web',
      commitSha: 'cccccccccccccccccccccccccccccccccccccccc',
      state: 'error',
      context: 'meowdeploy/web',
      description: 'Cancelled',
      fetchImpl,
      dnsResolver: publicDns,
    });
    assert.equal(res.reported, true);
    assert.equal(postedState, 'failed');
  });
});

describe('BitbucketProviderAdapter', () => {
  const adapter = new BitbucketProviderAdapter();

  it('parses push & PR webhooks, uses HMAC-SHA256, and reports build statuses', async () => {
    const body = Buffer.from(
      JSON.stringify({
        repository: { uuid: '{bb-1}', full_name: 'team/api' },
        push: {
          changes: [
            {
              closed: false,
              new: {
                type: 'branch',
                name: 'main',
                target: {
                  hash: 'dddddddddddddddddddddddddddddddddddddddd',
                  message: 'chore: release\n',
                  author: { raw: 'Bob <bob@example.com>' },
                },
              },
            },
          ],
        },
      }),
    );

    const sig = signSha256(body, 'bb-secret');
    assert.equal(
      adapter.verifyWebhookSignature(body, { 'x-hub-signature-256': sig }, 'bb-secret').valid,
      true,
    );
    const ev = adapter.parseWebhookEvent(body, {
      'x-event-key': 'repo:push',
      'x-request-uuid': 'bb-req-1',
    });
    assert.equal(ev.kind, 'push');
    if (ev.kind === 'push') {
      assert.equal(ev.branch, 'main');
      assert.equal(ev.commitMessage, 'chore: release');
    }

    let sentState = '';
    const fetchImpl: typeof fetch = async (_input, init) => {
      sentState = JSON.parse(String(init?.body)).state;
      return mockJsonResponse({ state: sentState }, 201);
    };
    const status = await adapter.reportCommitStatus({
      credential: { username: 'bot', secret: 'app-password-secret' },
      owner: 'team',
      name: 'api',
      commitSha: 'dddddddddddddddddddddddddddddddddddddddd',
      state: 'pending',
      context: 'meowdeploy/api',
      description: 'Building',
      fetchImpl,
      dnsResolver: publicDns,
    });
    assert.equal(status.reported, true);
    assert.equal(sentState, 'INPROGRESS');
  });
});
