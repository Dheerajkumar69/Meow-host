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

const DEFAULT_BITBUCKET_API_URL = 'https://api.bitbucket.org/2.0';

function extractBitbucketRepoIdentity(payload: Record<string, unknown>): WebhookRepositoryIdentity {
  const repo = payload.repository as Record<string, unknown> | undefined;
  const fullName = typeof repo?.full_name === 'string' ? repo.full_name : null;
  const parsed = splitOwnerRepo(fullName);
  const workspace = repo?.workspace as Record<string, unknown> | undefined;
  const owner =
    parsed.owner ?? (typeof workspace?.slug === 'string' ? workspace.slug : null);
  const name = parsed.name ?? (typeof repo?.name === 'string' ? repo.name : null);
  return {
    owner,
    name,
    fullName: parsed.fullName ?? (owner && name ? `${owner}/${name}` : null),
    externalId: typeof repo?.uuid === 'string' ? repo.uuid : null,
  };
}

function buildBitbucketAuthHeader(credential: ProviderCredential): Record<string, string> {
  if (credential.username && credential.username.trim().length > 0) {
    const encoded = Buffer.from(
      `${credential.username.trim()}:${credential.secret}`,
      'utf8',
    ).toString('base64');
    return { Authorization: `Basic ${encoded}` };
  }
  return { Authorization: `Bearer ${credential.secret}` };
}

export class BitbucketProviderAdapter implements GitAutomationProviderAdapter {
  public readonly provider = 'bitbucket' as const;

  public getDefaultApiBaseUrl(): string {
    return DEFAULT_BITBUCKET_API_URL;
  }

  public getRequiredScopes(): ProviderScopeRequirement[] {
    return [
      { name: 'repository', access: 'read', purpose: 'List repositories and fetch source code from private repos.' },
      { name: 'pullrequest', access: 'read', purpose: 'Optional: inspect PR metadata for preview deployments.' },
      { name: 'repository:write', access: 'write', purpose: 'Optional: post build status updates to commits (when supported).' },
    ];
  }

  public getWebhookSetupInfo() {
    return {
      signatureHeader: 'X-Hub-Signature-256',
      eventHeader: 'X-Event-Key',
      deliveryHeader: 'X-Request-UUID',
      recommendedEvents: ['repo:push', 'pullrequest:created', 'pullrequest:updated', 'pullrequest:fulfilled', 'pullrequest:rejected'],
      secretFormatNote: 'Paste the generated webhook secret into Bitbucket repository webhook settings.',
    };
  }

  public async verifyToken(
    credential: ProviderCredential,
    options: ProviderRequestOptions = {},
  ): Promise<TokenVerificationResult> {
    const baseUrl = await validateApiBaseUrl(options.apiBaseUrl, DEFAULT_BITBUCKET_API_URL, options);
    try {
      const res = await providerJsonRequest<Record<string, unknown>>({
        url: `${baseUrl}/user`,
        headers: buildBitbucketAuthHeader(credential),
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
          error: extractErrorMessage(res.data, `Bitbucket returned HTTP ${res.status}.`, [credential.secret]),
        };
      }

      const rawScopes = res.headers.get('x-oauth-scopes');
      const scopes = rawScopes
        ? rawScopes
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

      return {
        valid: true,
        provider: this.provider,
        username: typeof res.data?.username === 'string' ? res.data.username : null,
        displayName: typeof res.data?.display_name === 'string' ? res.data.display_name : null,
        scopes,
      };
    } catch (err) {
      return {
        valid: false,
        provider: this.provider,
        username: null,
        displayName: null,
        scopes: [],
        error: redactString(
          err instanceof Error ? err.message : 'Unable to reach Bitbucket API.',
          [credential.secret],
        ),
      };
    }
  }

  public async listRepositories(input: ListRepositoriesInput): Promise<ListRepositoriesResult> {
    const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_BITBUCKET_API_URL, input);
    const page = Math.max(1, input.page ?? 1);
    const perPage = Math.min(Math.max(1, input.perPage ?? 30), 100);

    const url = new URL(`${baseUrl}/repositories`);
    url.searchParams.set('role', 'member');
    url.searchParams.set('pagelen', String(perPage));
    url.searchParams.set('page', String(page));
    url.searchParams.set('sort', '-updated_on');
    if (input.search?.trim()) {
      const safe = input.search.trim().replace(/["\\]/g, '');
      if (safe) {
        url.searchParams.set('q', `name ~ "${safe}"`);
      }
    }

    const res = await providerJsonRequest<Record<string, unknown>>({
      url: url.toString(),
      headers: buildBitbucketAuthHeader(input.credential),
      secretsToRedact: [input.credential.secret],
      options: input,
    });

    if (!res.ok) {
      throw new Error(
        extractErrorMessage(res.data, `Bitbucket repository listing failed (HTTP ${res.status}).`, [
          input.credential.secret,
        ]),
      );
    }

    const values = Array.isArray(res.data?.values)
      ? (res.data.values as Array<Record<string, unknown>>)
      : [];
    const items: RemoteRepositorySummary[] = [];
    for (const repo of values) {
      const fullName = typeof repo.full_name === 'string' ? repo.full_name : '';
      const parsed = splitOwnerRepo(fullName);
      if (!parsed.owner || !parsed.name) continue;
      const links = repo.links as Record<string, unknown> | undefined;
      const cloneLinks = Array.isArray(links?.clone)
        ? (links.clone as Array<Record<string, unknown>>)
        : [];
      const httpsClone = cloneLinks.find((l) => l.name === 'https')?.href;
      const htmlLink = (links?.html as Record<string, unknown> | undefined)?.href;
      const mainBranch = (repo.mainbranch as Record<string, unknown> | undefined)?.name;
      items.push({
        externalId: typeof repo.uuid === 'string' ? repo.uuid : fullName,
        owner: parsed.owner,
        name: parsed.name,
        fullName,
        defaultBranch: typeof mainBranch === 'string' ? mainBranch : 'main',
        isPrivate: Boolean(repo.is_private),
        cloneUrl:
          typeof httpsClone === 'string'
            ? httpsClone
            : `https://bitbucket.org/${parsed.owner}/${parsed.name}.git`,
        htmlUrl:
          typeof htmlLink === 'string'
            ? htmlLink
            : `https://bitbucket.org/${parsed.owner}/${parsed.name}`,
        description: typeof repo.description === 'string' ? repo.description : null,
        updatedAt: typeof repo.updated_on === 'string' ? repo.updated_on : null,
      });
    }

    const hasMore = typeof res.data?.next === 'string' && res.data.next.length > 0;
    return { items, page, perPage, hasMore };
  }

  public async listBranches(input: ListBranchesInput): Promise<RemoteBranchSummary[]> {
    const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_BITBUCKET_API_URL, input);
    const owner = encodeURIComponent(input.owner);
    const name = encodeURIComponent(input.name);
    const res = await providerJsonRequest<Record<string, unknown>>({
      url: `${baseUrl}/repositories/${owner}/${name}/refs/branches?pagelen=100`,
      headers: buildBitbucketAuthHeader(input.credential),
      secretsToRedact: [input.credential.secret],
      options: input,
    });

    if (!res.ok) {
      throw new Error(
        extractErrorMessage(res.data, `Bitbucket branch listing failed (HTTP ${res.status}).`, [
          input.credential.secret,
        ]),
      );
    }

    const values = Array.isArray(res.data?.values)
      ? (res.data.values as Array<Record<string, unknown>>)
      : [];
    const out: RemoteBranchSummary[] = [];
    for (const branch of values) {
      if (typeof branch.name !== 'string') continue;
      const target = branch.target as Record<string, unknown> | undefined;
      out.push({
        name: branch.name,
        commitSha: typeof target?.hash === 'string' ? target.hash : null,
        isProtected: false,
      });
    }
    return out;
  }

  public verifyWebhookSignature(
    rawBody: Buffer,
    headers: WebhookHeaders,
    secret: string,
  ): WebhookSignatureResult {
    const sig =
      getHeaderValue(headers, 'x-hub-signature-256') ??
      getHeaderValue(headers, 'x-hub-signature');
    return verifyHmacSha256Signature(rawBody, sig, secret, 'sha256=');
  }

  public parseWebhookEvent(rawBody: Buffer, headers: WebhookHeaders): ParsedWebhookEvent {
    const eventType = getHeaderValue(headers, 'x-event-key') || 'unknown';
    const deliveryId =
      getHeaderValue(headers, 'x-request-uuid') || buildFallbackDeliveryId(rawBody, 'bb');
    const payload = parseJsonBody(rawBody);
    const repository = extractBitbucketRepoIdentity(payload);

    if (eventType === 'repo:push') {
      const push = payload.push as Record<string, unknown> | undefined;
      const changes = Array.isArray(push?.changes)
        ? (push.changes as Array<Record<string, unknown>>)
        : [];
      const change = changes[0];
      const next = change?.new as Record<string, unknown> | undefined;
      const old = change?.old as Record<string, unknown> | undefined;
      const refType = typeof next?.type === 'string' ? next.type : typeof old?.type === 'string' ? old.type : '';
      if (refType && refType !== 'branch') {
        return {
          kind: 'ignored',
          deliveryId,
          eventType,
          repository,
          reason: `Push change type '${refType}' is not a branch.`,
        };
      }
      const deleted = Boolean(change?.closed) || !next;
      const branch =
        typeof next?.name === 'string'
          ? next.name
          : typeof old?.name === 'string'
            ? old.name
            : '';
      if (!branch) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType,
          repository,
          reason: 'Push branch name is missing.',
        };
      }
      const target = next?.target as Record<string, unknown> | undefined;
      const author = target?.author as Record<string, unknown> | undefined;
      const actor = payload.actor as Record<string, unknown> | undefined;

      return {
        kind: 'push',
        deliveryId,
        eventType,
        repository,
        branch,
        commitSha: typeof target?.hash === 'string' ? target.hash : '',
        commitMessage:
          typeof target?.message === 'string'
            ? target.message.split('\n')[0]!.slice(0, 200)
            : null,
        authorName:
          typeof author?.raw === 'string'
            ? author.raw
            : typeof actor?.display_name === 'string'
              ? actor.display_name
              : null,
        deleted,
      };
    }

    if (
      eventType === 'pullrequest:created' ||
      eventType === 'pullrequest:updated' ||
      eventType === 'pullrequest:fulfilled' ||
      eventType === 'pullrequest:rejected'
    ) {
      const pr = payload.pullrequest as Record<string, unknown> | undefined;
      const prNumber = Number(pr?.id ?? 0);
      if (!Number.isInteger(prNumber) || prNumber < 1) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType,
          repository,
          reason: 'Pull request ID is missing or invalid.',
        };
      }
      const action =
        eventType === 'pullrequest:created'
          ? 'opened'
          : eventType === 'pullrequest:updated'
            ? 'synchronize'
            : 'closed';
      const source = pr?.source as Record<string, unknown> | undefined;
      const dest = pr?.destination as Record<string, unknown> | undefined;
      const sourceBranch = source?.branch as Record<string, unknown> | undefined;
      const sourceCommit = source?.commit as Record<string, unknown> | undefined;
      const sourceRepo = source?.repository as Record<string, unknown> | undefined;
      const destRepo = dest?.repository as Record<string, unknown> | undefined;
      const sourceFull =
        typeof sourceRepo?.full_name === 'string' ? sourceRepo.full_name.toLowerCase() : null;
      const destFull =
        typeof destRepo?.full_name === 'string' ? destRepo.full_name.toLowerCase() : null;
      const isFork = sourceFull !== null && destFull !== null && sourceFull !== destFull;
      const author = pr?.author as Record<string, unknown> | undefined;
      const links = pr?.links as Record<string, unknown> | undefined;
      const htmlLink = (links?.html as Record<string, unknown> | undefined)?.href;

      return {
        kind: 'pull_request',
        deliveryId,
        eventType,
        repository,
        action,
        prNumber,
        branch: typeof sourceBranch?.name === 'string' ? sourceBranch.name : `pr-${prNumber}`,
        headSha: typeof sourceCommit?.hash === 'string' ? sourceCommit.hash : null,
        title: typeof pr?.title === 'string' ? pr.title.slice(0, 200) : null,
        authorName: typeof author?.display_name === 'string' ? author.display_name : null,
        htmlUrl: typeof htmlLink === 'string' ? htmlLink : null,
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
      const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_BITBUCKET_API_URL, input);
      const owner = encodeURIComponent(input.owner);
      const name = encodeURIComponent(input.name);
      const sha = encodeURIComponent(input.commitSha);
      const bbState =
        input.state === 'pending'
          ? 'INPROGRESS'
          : input.state === 'success'
            ? 'SUCCESSFUL'
            : 'FAILED';

      const body: Record<string, unknown> = {
        key: input.context.slice(0, 40),
        state: bbState,
        name: input.context.slice(0, 100),
        description: input.description.slice(0, 140),
        ...(input.targetUrl ? { url: input.targetUrl } : {}),
      };

      const res = await providerJsonRequest<Record<string, unknown>>({
        url: `${baseUrl}/repositories/${owner}/${name}/commit/${sha}/statuses/build`,
        method: 'POST',
        headers: buildBitbucketAuthHeader(input.credential),
        body,
        secretsToRedact: [input.credential.secret],
        options: input,
      });

      if (!res.ok) {
        return {
          reported: false,
          state: input.state,
          error: extractErrorMessage(res.data, `Bitbucket status update failed (HTTP ${res.status}).`, [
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
          err instanceof Error ? err.message : 'Bitbucket commit status request failed.',
          [input.credential.secret],
        ),
      };
    }
  }
}
