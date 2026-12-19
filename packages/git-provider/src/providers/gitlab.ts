import { redactString } from '@meowdeploy/shared';
import {
  buildFallbackDeliveryId,
  constantTimeStringEqual,
  extractErrorMessage,
  getHeaderValue,
  parseJsonBody,
  providerJsonRequest,
  splitOwnerRepo,
  validateApiBaseUrl,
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

const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4';

function extractGitLabRepoIdentity(payload: Record<string, unknown>): WebhookRepositoryIdentity {
  const project = payload.project as Record<string, unknown> | undefined;
  const fullName =
    typeof project?.path_with_namespace === 'string' ? project.path_with_namespace : null;
  const parsed = splitOwnerRepo(fullName);
  const namespace = typeof project?.namespace === 'string' ? project.namespace : null;
  const name = parsed.name ?? (typeof project?.name === 'string' ? project.name : null);
  return {
    owner: parsed.owner ?? namespace,
    name,
    fullName: parsed.fullName ?? fullName,
    externalId: project?.id !== undefined ? String(project.id) : null,
  };
}

export class GitLabProviderAdapter implements GitAutomationProviderAdapter {
  public readonly provider = 'gitlab' as const;

  public getDefaultApiBaseUrl(): string {
    return DEFAULT_GITLAB_API_URL;
  }

  public getRequiredScopes(): ProviderScopeRequirement[] {
    return [
      { name: 'read_api', access: 'read', purpose: 'List projects and branches via the GitLab API.' },
      { name: 'read_repository', access: 'read', purpose: 'Fetch source code from private repositories.' },
      { name: 'api', access: 'write', purpose: 'Optional: only needed if reporting commit/pipeline status back to GitLab.' },
    ];
  }

  public getWebhookSetupInfo() {
    return {
      signatureHeader: 'X-Gitlab-Token',
      eventHeader: 'X-Gitlab-Event',
      deliveryHeader: 'X-Gitlab-Event-UUID',
      recommendedEvents: ['Push events', 'Merge request events'],
      secretFormatNote: 'Paste the generated webhook secret into GitLab "Secret token".',
    };
  }

  private headers(credential: ProviderCredential): Record<string, string> {
    return {
      'PRIVATE-TOKEN': credential.secret,
    };
  }

  public async verifyToken(
    credential: ProviderCredential,
    options: ProviderRequestOptions = {},
  ): Promise<TokenVerificationResult> {
    const baseUrl = await validateApiBaseUrl(options.apiBaseUrl, DEFAULT_GITLAB_API_URL, options);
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
          error: extractErrorMessage(res.data, `GitLab returned HTTP ${res.status}.`, [credential.secret]),
        };
      }

      let scopes: string[] = [];
      try {
        const selfToken = await providerJsonRequest<Record<string, unknown>>({
          url: `${baseUrl}/personal_access_tokens/self`,
          headers: this.headers(credential),
          secretsToRedact: [credential.secret],
          options,
        });
        if (selfToken.ok && Array.isArray(selfToken.data?.scopes)) {
          scopes = selfToken.data.scopes.filter((s): s is string => typeof s === 'string');
        }
      } catch {
        // Project/group tokens may not support /personal_access_tokens/self.
      }

      return {
        valid: true,
        provider: this.provider,
        username: typeof res.data?.username === 'string' ? res.data.username : null,
        displayName: typeof res.data?.name === 'string' ? res.data.name : null,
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
          err instanceof Error ? err.message : 'Unable to reach GitLab API.',
          [credential.secret],
        ),
      };
    }
  }

  public async listRepositories(input: ListRepositoriesInput): Promise<ListRepositoriesResult> {
    const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_GITLAB_API_URL, input);
    const page = Math.max(1, input.page ?? 1);
    const perPage = Math.min(Math.max(1, input.perPage ?? 30), 100);

    const url = new URL(`${baseUrl}/projects`);
    url.searchParams.set('membership', 'true');
    url.searchParams.set('simple', 'true');
    url.searchParams.set('order_by', 'last_activity_at');
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('page', String(page));
    if (input.search?.trim()) {
      url.searchParams.set('search', input.search.trim());
    }

    const res = await providerJsonRequest<Array<Record<string, unknown>>>({
      url: url.toString(),
      headers: this.headers(input.credential),
      secretsToRedact: [input.credential.secret],
      options: input,
    });

    if (!res.ok) {
      throw new Error(
        extractErrorMessage(res.data, `GitLab project listing failed (HTTP ${res.status}).`, [
          input.credential.secret,
        ]),
      );
    }

    const rawItems = Array.isArray(res.data) ? res.data : [];
    const items: RemoteRepositorySummary[] = [];
    for (const proj of rawItems) {
      const fullName = typeof proj.path_with_namespace === 'string' ? proj.path_with_namespace : '';
      const parsed = splitOwnerRepo(fullName);
      if (!parsed.owner || !parsed.name) continue;
      items.push({
        externalId: String(proj.id ?? fullName),
        owner: parsed.owner,
        name: parsed.name,
        fullName,
        defaultBranch: typeof proj.default_branch === 'string' ? proj.default_branch : 'main',
        isPrivate: proj.visibility !== 'public',
        cloneUrl: typeof proj.http_url_to_repo === 'string' ? proj.http_url_to_repo : '',
        htmlUrl: typeof proj.web_url === 'string' ? proj.web_url : '',
        description: typeof proj.description === 'string' ? proj.description : null,
        updatedAt: typeof proj.last_activity_at === 'string' ? proj.last_activity_at : null,
      });
    }

    const nextPage = res.headers.get('x-next-page');
    const hasMore = Boolean(nextPage && nextPage.trim() !== '') || rawItems.length === perPage;
    return { items, page, perPage, hasMore };
  }

  public async listBranches(input: ListBranchesInput): Promise<RemoteBranchSummary[]> {
    const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_GITLAB_API_URL, input);
    const projectPath = encodeURIComponent(`${input.owner}/${input.name}`);
    const res = await providerJsonRequest<Array<Record<string, unknown>>>({
      url: `${baseUrl}/projects/${projectPath}/repository/branches?per_page=100`,
      headers: this.headers(input.credential),
      secretsToRedact: [input.credential.secret],
      options: input,
    });

    if (!res.ok) {
      throw new Error(
        extractErrorMessage(res.data, `GitLab branch listing failed (HTTP ${res.status}).`, [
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
        commitSha: typeof commit?.id === 'string' ? commit.id : null,
        isProtected: Boolean(branch.protected),
      });
    }
    return out;
  }

  public verifyWebhookSignature(
    _rawBody: Buffer,
    headers: WebhookHeaders,
    secret: string,
  ): WebhookSignatureResult {
    if (!secret) {
      return { valid: false, reason: 'Webhook secret is not configured.' };
    }
    const token = getHeaderValue(headers, 'x-gitlab-token');
    if (!token) {
      return { valid: false, reason: 'Missing X-Gitlab-Token header.' };
    }
    return constantTimeStringEqual(token, secret)
      ? { valid: true }
      : { valid: false, reason: 'GitLab webhook secret token mismatch.' };
  }

  public parseWebhookEvent(rawBody: Buffer, headers: WebhookHeaders): ParsedWebhookEvent {
    const eventHeader = getHeaderValue(headers, 'x-gitlab-event') || 'unknown';
    const deliveryId =
      getHeaderValue(headers, 'x-gitlab-event-uuid') || buildFallbackDeliveryId(rawBody, 'gl');
    const payload = parseJsonBody(rawBody);
    const objectKind = typeof payload.object_kind === 'string' ? payload.object_kind : '';
    const repository = extractGitLabRepoIdentity(payload);

    if (objectKind === 'push' || eventHeader === 'Push Hook') {
      const ref = typeof payload.ref === 'string' ? payload.ref : '';
      if (!ref.startsWith('refs/heads/')) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType: eventHeader,
          repository,
          reason: `Push ref '${ref || 'unknown'}' is not a branch head.`,
        };
      }
      const branch = ref.slice('refs/heads/'.length);
      const afterSha = typeof payload.after === 'string' ? payload.after : '';
      const deleted = /^0+$/.test(afterSha);
      const commits = Array.isArray(payload.commits)
        ? (payload.commits as Array<Record<string, unknown>>)
        : [];
      const latestCommit = commits[commits.length - 1];
      const commitAuthor = latestCommit?.author as Record<string, unknown> | undefined;

      return {
        kind: 'push',
        deliveryId,
        eventType: eventHeader,
        repository,
        branch,
        commitSha:
          typeof latestCommit?.id === 'string'
            ? latestCommit.id
            : !deleted
              ? afterSha
              : '',
        commitMessage:
          typeof latestCommit?.message === 'string'
            ? latestCommit.message.split('\n')[0]!.slice(0, 200)
            : null,
        authorName:
          typeof commitAuthor?.name === 'string'
            ? commitAuthor.name
            : typeof payload.user_name === 'string'
              ? payload.user_name
              : null,
        deleted,
      };
    }

    if (objectKind === 'merge_request' || eventHeader === 'Merge Request Hook') {
      const attrs = payload.object_attributes as Record<string, unknown> | undefined;
      const rawAction = typeof attrs?.action === 'string' ? attrs.action : '';
      let mappedAction: 'opened' | 'synchronize' | 'reopened' | 'closed' | null = null;
      if (rawAction === 'open') mappedAction = 'opened';
      else if (rawAction === 'reopen') mappedAction = 'reopened';
      else if (rawAction === 'update') mappedAction = 'synchronize';
      else if (rawAction === 'close' || rawAction === 'merge') mappedAction = 'closed';

      if (!mappedAction) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType: eventHeader,
          repository,
          reason: `Merge request action '${rawAction || 'unknown'}' is ignored.`,
        };
      }

      const prNumber = Number(attrs?.iid ?? 0);
      if (!Number.isInteger(prNumber) || prNumber < 1) {
        return {
          kind: 'ignored',
          deliveryId,
          eventType: eventHeader,
          repository,
          reason: 'Merge request IID is missing or invalid.',
        };
      }

      const sourceProjectId = attrs?.source_project_id;
      const targetProjectId = attrs?.target_project_id;
      const isFork =
        sourceProjectId !== undefined &&
        targetProjectId !== undefined &&
        String(sourceProjectId) !== String(targetProjectId);
      const lastCommit = attrs?.last_commit as Record<string, unknown> | undefined;
      const user = payload.user as Record<string, unknown> | undefined;

      return {
        kind: 'pull_request',
        deliveryId,
        eventType: eventHeader,
        repository,
        action: mappedAction,
        prNumber,
        branch:
          typeof attrs?.source_branch === 'string' ? attrs.source_branch : `mr-${prNumber}`,
        headSha: typeof lastCommit?.id === 'string' ? lastCommit.id : null,
        title: typeof attrs?.title === 'string' ? attrs.title.slice(0, 200) : null,
        authorName:
          typeof user?.username === 'string'
            ? user.username
            : typeof user?.name === 'string'
              ? user.name
              : null,
        htmlUrl: typeof attrs?.url === 'string' ? attrs.url : null,
        isFork,
      };
    }

    return {
      kind: 'ignored',
      deliveryId,
      eventType: eventHeader,
      repository,
      reason: `Event type '${eventHeader}' is not handled.`,
    };
  }

  public async reportCommitStatus(input: CommitStatusInput): Promise<CommitStatusResult> {
    try {
      const baseUrl = await validateApiBaseUrl(input.apiBaseUrl, DEFAULT_GITLAB_API_URL, input);
      const projectPath = encodeURIComponent(`${input.owner}/${input.name}`);
      const sha = encodeURIComponent(input.commitSha);
      const glState =
        input.state === 'pending'
          ? 'pending'
          : input.state === 'success'
            ? 'success'
            : 'failed';

      const body: Record<string, unknown> = {
        state: glState,
        name: input.context.slice(0, 100),
        description: input.description.slice(0, 140),
        ...(input.targetUrl ? { target_url: input.targetUrl } : {}),
      };

      const res = await providerJsonRequest<Record<string, unknown>>({
        url: `${baseUrl}/projects/${projectPath}/statuses/${sha}`,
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
          error: extractErrorMessage(res.data, `GitLab status update failed (HTTP ${res.status}).`, [
            input.credential.secret,
          ]),
        };
      }

      return {
        reported: true,
        state: input.state,
        providerUrl: typeof res.data?.target_url === 'string' ? res.data.target_url : null,
      };
    } catch (err) {
      return {
        reported: false,
        state: input.state,
        error: redactString(
          err instanceof Error ? err.message : 'GitLab commit status request failed.',
          [input.credential.secret],
        ),
      };
    }
  }
}
