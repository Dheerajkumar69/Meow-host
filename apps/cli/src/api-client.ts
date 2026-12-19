import { CliError, CliExitCode, DEFAULT_SERVER_URL, type CliContext } from './types.js';
import { loadCredentials, loadProjectLink, validateServerUrl } from './credentials.js';

export interface ResolvedAuth {
  url: string;
  token: string | undefined;
}

export function resolveAuth(ctx: CliContext, requireToken = true): ResolvedAuth {
  const link = loadProjectLink(ctx.cwd);
  const creds = loadCredentials(ctx.env);

  const rawUrl =
    ctx.serverUrlOverride ??
    ctx.env.MEOWDEPLOY_URL?.trim() ??
    link?.serverUrl ??
    creds.activeUrl ??
    DEFAULT_SERVER_URL;
  const url = validateServerUrl(rawUrl, ctx.allowInsecureHttp);

  const envToken = ctx.env.MEOWDEPLOY_TOKEN?.trim();
  const profileToken = creds.profiles[url]?.token;
  const token = envToken || profileToken;

  if (requireToken && !token) {
    throw new CliError(
      `Not authenticated for ${url}. Run 'meowdeploy login --url ${url}' or set MEOWDEPLOY_TOKEN.`,
      {
        exitCode: CliExitCode.AUTH,
        code: 'AUTHENTICATION_REQUIRED',
      },
    );
  }

  return { url, token };
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  requireAuth?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export class ApiClient {
  public readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: {
    baseUrl: string;
    token?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  public static fromContext(ctx: CliContext, requireToken = true): ApiClient {
    const auth = resolveAuth(ctx, requireToken);
    return new ApiClient({
      baseUrl: auth.url,
      ...(auth.token ? { token: auth.token } : {}),
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.timeoutMs,
    });
  }

  public async request<T = unknown>(
    apiPath: string,
    options: ApiRequestOptions = {},
  ): Promise<{ status: number; headers: Headers; data: T }> {
    const url = new URL(`${this.baseUrl}${apiPath}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    if (this.token && options.requireAuth !== false) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: options.method ?? 'GET',
        headers,
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliError(`Failed to reach MeowDeploy API at ${this.baseUrl}: ${msg}`, {
        exitCode: CliExitCode.ERROR,
        code: 'NETWORK_ERROR',
      });
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    if (!response.ok) {
      const errObj = (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)?.error;
      const message =
        errObj?.message ??
        `API request failed with HTTP ${response.status} (${options.method ?? 'GET'} ${apiPath}).`;
      const code = errObj?.code ?? `HTTP_${response.status}`;

      let exitCode: (typeof CliExitCode)[keyof typeof CliExitCode] = CliExitCode.ERROR;
      if (response.status === 401 || response.status === 403) exitCode = CliExitCode.AUTH;
      else if (response.status === 501) exitCode = CliExitCode.UNSUPPORTED;

      throw new CliError(message, {
        exitCode,
        code,
        ...(errObj?.details ? { details: errObj.details } : {}),
      });
    }

    return { status: response.status, headers: response.headers, data: parsed as T };
  }

  public async resolveProjectId(idOrSlug: string): Promise<string> {
    const res = await this.request<{
      items: Array<{ id: string; slug: string }>;
    }>('/api/v1/projects', { query: { page: 1, limit: 200 } });
    const match = res.data.items.find((p) => p.id === idOrSlug || p.slug === idOrSlug);
    if (!match) {
      throw new CliError(`Project '${idOrSlug}' was not found.`, {
        exitCode: CliExitCode.ERROR,
        code: 'NOT_FOUND',
      });
    }
    return match.id;
  }

  public async resolveApp(idOrSlug: string, projectId?: string): Promise<{
    id: string;
    slug: string;
    projectId: string;
    type: string;
    name: string;
    status: string;
    currentReleaseId: string | null;
  }> {
    const res = await this.request<{
      items: Array<{
        id: string;
        slug: string;
        projectId: string;
        type: string;
        name: string;
        status: string;
        currentReleaseId: string | null;
      }>;
    }>('/api/v1/apps', {
      query: { page: 1, limit: 200, ...(projectId ? { projectId } : {}) },
    });
    const exactId = res.data.items.find((a) => a.id === idOrSlug);
    if (exactId) return exactId;
    const bySlug = res.data.items.filter((a) => a.slug === idOrSlug);
    if (bySlug.length === 1) return bySlug[0]!;
    if (bySlug.length > 1) {
      throw new CliError(
        `Multiple applications share slug '${idOrSlug}'. Specify the exact app ID or pass --project.`,
        { exitCode: CliExitCode.USAGE, code: 'AMBIGUOUS_APP' },
      );
    }
    throw new CliError(`Application '${idOrSlug}' was not found.`, {
      exitCode: CliExitCode.ERROR,
      code: 'NOT_FOUND',
    });
  }
}
