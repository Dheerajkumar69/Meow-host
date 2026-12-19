import { redactString } from '@meowdeploy/shared';
import {
  buildFallbackDeliveryId,
  extractErrorMessage,
  getHeaderValue,
  parseJsonBody,
  providerJsonRequest,
  splitOwnerRepo,
  validateApiBaseUrl,
  verifyHmacSha256Signature,
} from './http.js';
import type {
  CommitStatusInput,
  CommitStatusResult,
  GitAutomationProviderAdapter,
  ListBranchesInput,
  ListRepositoriesInput,
  ListRepositoriesResult,
  ParsedWebhookEvent,
  ProviderCredential,
  ProviderRequestOptions,
  ProviderScopeRequirement,
  RemoteBranchSummary,
  RemoteRepositorySummary,
  TokenVerificationResult,
  WebhookHeaders,
  WebhookRepositoryIdentity,
  WebhookSignatureResult,
} from './types.js';

const DEFAULT_GITHUB_API_URL = 'https://api.github.com';

function extractGitHubRepoIdentity(payload: Record<string, unknown>): WebhookRepositoryIdentity {
  const repo = payload.repository as Record<string, unknown> | undefined;
  const fullName = typeof repo?.full_name === 'string' ? repo.full_name : null;
  const parsed = splitOwnerRepo(fullName);
  const ownerObj = repo?.owner as Record<string, unknown> | undefined;
  const owner =
    parsed.owner ??
    (typeof ownerObj?.login === 'string'
      ? ownerObj.login
      : typeof ownerObj?.name === 'string'
        ? ownerObj.name
        : null);
  const name = parsed.name ?? (typeof repo?.name === 'string' ? repo.name : null);
  return {
    owner,
    name,
    fullName: parsed.fullName ?? (owner && name ? `${owner}/${name}` : null),
    externalId: repo?.id !== undefined ? String(repo.id) : null,
  };
}

export class GitHubProviderAdapter implements GitAutomationProviderAdapter {
  public readonly provider = 'github' as const;

  public getDefaultApiBaseUrl(): string {
    return DEFAULT_GITHUB_API_URL;
  }

  public getRequiredScopes(): ProviderScopeRequirement[] {
    return [
      { name: 'Contents', access: 'read', purpose: 'Fetch source code from private repositories and list branches.' },
      { name: 'Metadata', access: 'read', purpose: 'List repositories and read default branch metadata.' },
      { name: 'Commit statuses', access: 'write', purpose: 'Optional: report pending/success/failure status back to commits and PRs.' },
      { name: 'Pull requests', access: 'read', purpose: 'Optional: inspect PR metadata for preview deployments.' },
    ];
  }

  public getWebhookSetupInfo() {
    return {
      signatureHeader: 'X-Hub-Signature-256',
      eventHeader: 'X-GitHub-Event',
      deliveryHeader: 'X-GitHub-Delivery',
      recommendedEvents: ['push', 'pull_request', 'ping'],
      secretFormatNote: 'Set Content type to application/json and paste the generated webhook secret.',
    };
  }

  private headers(credential: ProviderCredential): Record<string, string> {
    return {
      Authorization: `Bearer ${credential.secret}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }

  public async verifyToken(
    credential: ProviderCredential,
    options: ProviderRequestOptions = {},
  ): Promise<TokenVerificationResult> {
    const baseUrl = await validateApiBaseUrl(options.apiBaseUrl, DEFAULT_GITHUB_API_URL, options);
    try {
      const res = await providerJsonRequest<Record<string, unknown>>({
        url: `${baseUrl}/user`,
        headers: this.headers(credential),
        secretsToRedact: [credential.secret],
        options,
      });

      if (!res.ok) {
        return {
          valid: false,
          provider: this.provider,
          username: null,
          displayName: null,
          scopes: [],
          error: extractErrorMessage(res.data, `GitHub returned HTTP ${res.status}.`, [credential.secret]),
        };
      }

      const rawScopes = res.headers.get('x-oauth-scopes');
      const scopes = rawScopes
        ? rawScopes
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const isFineGrained = rawScopes === null;

      return {
        valid: true,
        provider: this.provider,
        username: typeof res.data?.login === 'string' ? res.data.login : null,
        displayName: typeof res.data?.name === 'string' ? res.data.name : null,
        scopes,
        ...(isFineGrained
          ? {
              warning:
                'GitHub does not return x-oauth-scopes for fine-grained tokens. Ensure Contents (read) and optionally Commit statuses (write) are granted.',
            }
          : {}),
      };
    } catch (err) {
      return {
        valid: false,
        provider: this.provider,
        username: null,
        displayName: null,
        scopes: [],
        error: redactString(
          err instanceof Error ? err.message : 'Unable to reach GitHub API.',
          [credential.secret],
        ),
      };
    }
  }

  public async listRepositories(input: ListRepositoriesInput): Promise<ListRepositoriesResult> {
    const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_GITHUB_API_URL, input);
    const page = Math.max(1, input.page ?? 1);
    const perPage = Math.min(Math.max(1, input.perPage ?? 30), 100);
    const search = input.search?.trim().toLowerCase() ?? '';

    const url = new URL(`${baseUrl}/user/repos`);
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('page', String(page));
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('affiliation', 'owner,collaborator,organization_member');

    const res = await providerJsonRequest<Array<Record<string, unknown>>>({
      url: url.toString(),
      headers: this.headers(input.credential),
      secretsToRedact: [input.credential.secret],
      options: input,
    });

    if (!res.ok) {
      throw new Error(
        extractErrorMessage(res.data, `GitHub repository listing failed (HTTP ${res.status}).`, [
          input.credential.secret,
        ]),
      );
    }

    const rawItems = Array.isArray(res.data) ? res.data : [];
    const mapped: RemoteRepositorySummary[] = [];
    for (const repo of rawItems) {
      const fullName = typeof repo.full_name === 'string' ? repo.full_name : '';
      const parsed = splitOwnerRepo(fullName);
      if (!parsed.owner || !parsed.name) continue;
      if (search) {
        const desc = typeof repo.description === 'string' ? repo.description.toLowerCase() : '';
        if (!fullName.toLowerCase().includes(search) && !desc.includes(search)) continue;
      }
      const cloneUrl = typeof repo.clone_url === 'string' ? repo.clone_url : '';
      const htmlUrl = typeof repo.html_url === 'string' ? repo.html_url : '';
      mapped.push({
        externalId: String(repo.id ?? fullName),
        owner: parsed.owner,
        name: parsed.name,
        fullName,
        defaultBranch: typeof repo.default_branch === 'string' ? repo.default_branch : 'main',
        isPrivate: Boolean(repo.private),
        cloneUrl,
        htmlUrl,
        description: typeof repo.description === 'string' ? repo.description : null,
        updatedAt: typeof repo.updated_at === 'string' ? repo.updated_at : null,
      });
    }

    const linkHeader = res.headers.get('link') ?? '';
    const hasMore = linkHeader.includes('rel="next"') || rawItems.length === perPage;
    return { items: mapped, page, perPage, hasMore };
  }

  public async listBranches(input: ListBranchesInput): Promise<RemoteBranchSummary[]> {
    const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_GITHUB_API_URL, input);
    const owner = encodeURIComponent(input.owner);
    const name = encodeURIComponent(input.name);
    const res = await providerJsonRequest<Array<Record<string, unknown>>>({
      url: `${baseUrl}/repos/${owner}/${name}/branches?per_page=100`,
      headers: this.headers(input.credential),
      secretsToRedact: [input.credential.secret],
      options: input,
    });

    if (!res.ok) {
      throw new Error(
        extractErrorMessage(res.data, `GitHub branch listing failed (HTTP ${res.status}).`, [
          input.credential.secret,
        ]),
      );
    }

    const raw = Array.isArray(res.data) ? res.data : [];
    const out: RemoteBranchSummary[] = [];
    for (const branch of raw) {
      if (typeof branch.name !== 'string') continue;
      const commit = branch.commit as Record<string, unknown> | undefined;
      out.push({
        name: branch.name,
        commitSha: typeof commit?.sha === 'string' ? commit.sha : null,
        isProtected: Boolean(branch.protected),
      });
    }
    return out;
  }

  public verifyWebhookSignature(
    rawBody: Buffer,
    headers: WebhookHeaders,
    secret: string,
  ): WebhookSignatureResult {
    const sig = getHeaderValue(headers, 'x-hub-signature-256');
    return verifyHmacSha256Signature(rawBody, sig, secret, 'sha256=');
  }

  public parseWebhookEvent(rawBody: Buffer, headers: WebhookHeaders): ParsedWebhookEvent {
    const eventType = getHeaderValue(headers, 'x-github-event') || 'unknown';
    const deliveryId =
      getHeaderValue(headers, 'x-github-delivery') || buildFallbackDeliveryId(rawBody, 'gh');
    const payload = parseJsonBody(rawBody);
    const repository = extractGitHubRepoIdentity(payload);

    if (eventType === 'ping') {
      return { kind: 'ping', deliveryId, eventType, repository };
    }

    if (eventType === 'push') {
      const ref = typeof payload.ref === 'string' ? payload.ref : '';
      if (!ref.startsWith('refs/heads/')) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType,
          repository,
          reason: `Push ref '${ref || 'unknown'}' is not a branch head.`,
        };
      }
      const branch = ref.slice('refs/heads/'.length);
      const deleted = Boolean(payload.deleted);
      const headCommit = payload.head_commit as Record<string, unknown> | undefined;
      const afterSha = typeof payload.after === 'string' ? payload.after : '';
      const commitSha =
        typeof headCommit?.id === 'string' && headCommit.id
          ? headCommit.id
          : afterSha && !/^0+$/.test(afterSha)
            ? afterSha
            : '';
      const author = headCommit?.author as Record<string, unknown> | undefined;
      const pusher = payload.pusher as Record<string, unknown> | undefined;
      return {
        kind: 'push',
        deliveryId,
        eventType,
        repository,
        branch,
        commitSha,
        commitMessage:
          typeof headCommit?.message === 'string'
            ? headCommit.message.split('\n')[0]!.slice(0, 200)
            : null,
        authorName:
          typeof author?.name === 'string'
            ? author.name
            : typeof pusher?.name === 'string'
              ? pusher.name
              : null,
        deleted,
      };
    }

    if (eventType === 'pull_request') {
      const rawAction = typeof payload.action === 'string' ? payload.action : '';
      if (
        rawAction !== 'opened' &&
        rawAction !== 'synchronize' &&
        rawAction !== 'reopened' &&
        rawAction !== 'closed'
      ) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType,
          repository,
          reason: `Pull request action '${rawAction || 'unknown'}' does not trigger deployment or cleanup.`,
        };
      }
      const pr = payload.pull_request as Record<string, unknown> | undefined;
      const prNumber = Number(payload.number ?? pr?.number ?? 0);
      if (!Number.isInteger(prNumber) || prNumber < 1) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType,
          repository,
          reason: 'Pull request number is missing or invalid.',
        };
      }
      const head = pr?.head as Record<string, unknown> | undefined;
      const base = pr?.base as Record<string, unknown> | undefined;
      const headRepo = head?.repo as Record<string, unknown> | undefined;
      const baseRepo = base?.repo as Record<string, unknown> | undefined;
      const headFull = typeof headRepo?.full_name === 'string' ? headRepo.full_name.toLowerCase() : null;
      const baseFull = typeof baseRepo?.full_name === 'string' ? baseRepo.full_name.toLowerCase() : null;
      const isFork =
        headRepo === null ||
        headRepo === undefined ||
        (headFull !== null && baseFull !== null && headFull !== baseFull);
      const user = pr?.user as Record<string, unknown> | undefined;

      return {
        kind: 'pull_request',
        deliveryId,
        eventType,
        repository,
        action: rawAction,
        prNumber,
        branch: typeof head?.ref === 'string' ? head.ref : `pr-${prNumber}`,
        headSha: typeof head?.sha === 'string' ? head.sha : null,
        title: typeof pr?.title === 'string' ? pr.title.slice(0, 200) : null,
        authorName: typeof user?.login === 'string' ? user.login : null,
        htmlUrl: typeof pr?.html_url === 'string' ? pr.html_url : null,
        isFork,
      };
    }

    return {
      kind: 'ignored',
      deliveryId,
      eventType,
      repository,
      reason: `Event type '${eventType}' is not handled.`,
    };
  }

  public async reportCommitStatus(input: CommitStatusInput): Promise<CommitStatusResult> {
    try {
      const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_GITHUB_API_URL, input);
      const owner = encodeURIComponent(input.owner);
      const name = encodeURIComponent(input.name);
      const sha = encodeURIComponent(input.commitSha);
      const body: Record<string, unknown> = {
        state: input.state,
        context: input.context.slice(0, 100),
        description: input.description.slice(0, 140),
        ...(input.targetUrl ? { target_url: input.targetUrl } : {}),
      };

      const res = await providerJsonRequest<Record<string, unknown>>({
        url: `${baseUrl}/repos/${owner}/${name}/statuses/${sha}`,
        method: 'POST',
        headers: this.headers(input.credential),
        body,
        secretsToRedact: [input.credential.secret],
        options: input,
      });

      if (!res.ok) {
        return {
          reported: false,
          state: input.state,
          error: extractErrorMessage(res.data, `GitHub status update failed (HTTP ${res.status}).`, [
            input.credential.secret,
          ]),
        };
      }

      return {
        reported: true,
        state: input.state,
        providerUrl: typeof res.data?.url === 'string' ? res.data.url : null,
      };
    } catch (err) {
      return {
        reported: false,
        state: input.state,
        error: redactString(
          err instanceof Error ? err.message : 'GitHub commit status request failed.',
          [input.credential.secret],
        ),
      };
    }
  }
}
