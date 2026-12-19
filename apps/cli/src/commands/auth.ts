import { ApiClient, resolveAuth } from '../api-client.js';
import {
  getCredentialsPath,
  loadCredentials,
  saveCredentials,
  validateServerUrl,
} from '../credentials.js';
import { formatTable, printResult, promptLine, readAllStdin } from '../output.js';
import {
  CliError,
  CliExitCode,
  DEFAULT_SERVER_URL,
  parseCommandArgs,
  type CliContext,
} from '../types.js';

function extractCookieHeader(headers: Headers): string | null {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : [];
  if (cookies.length === 0) {
    const single = headers.get('set-cookie');
    if (!single) return null;
    cookies.push(single);
  }
  const mdSession = cookies.find((c) => c.trim().startsWith('md_session='));
  if (!mdSession) return null;
  return mdSession.split(';')[0]!.trim();
}

export async function handleLogin(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    strings: ['email', 'label', 'totp', 'recovery-code', 'expires-days'],
    booleans: ['password-stdin', 'token-stdin'],
  });

  const rawUrl =
    ctx.serverUrlOverride ??
    ctx.env.MEOWDEPLOY_URL?.trim() ??
    loadCredentials(ctx.env).activeUrl ??
    DEFAULT_SERVER_URL;
  const url = validateServerUrl(rawUrl, ctx.allowInsecureHttp);

  let token: string;
  let userEmail = 'unknown';
  let userRole = 'unknown';

  if (parsed.flags['token-stdin']) {
    token = (await readAllStdin(ctx.io.stdin, 4096)).trim();
    if (!token) {
      throw new CliError('No API token received on stdin.', {
        exitCode: CliExitCode.USAGE,
        code: 'EMPTY_TOKEN',
      });
    }
    const client = new ApiClient({ baseUrl: url, token, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs });
    const me = await client.request<{ user: { email: string; role: string } }>('/api/v1/auth/me');
    userEmail = me.data.user.email;
    userRole = me.data.user.role;
  } else {
    const email =
      typeof parsed.flags.email === 'string'
        ? parsed.flags.email.trim()
        : await promptLine(ctx, 'Email: ');
    const password = parsed.flags['password-stdin']
      ? (await readAllStdin(ctx.io.stdin, 4096)).replace(/\r?\n$/, '')
      : await promptLine(ctx, 'Password: ', { hidden: true });

    if (!email || !password) {
      throw new CliError('Email and password are required.', {
        exitCode: CliExitCode.USAGE,
        code: 'MISSING_CREDENTIALS',
      });
    }

    const client = new ApiClient({ baseUrl: url, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs });
    const loginBody: Record<string, unknown> = { email, password };
    if (typeof parsed.flags.totp === 'string') loginBody.totpCode = parsed.flags.totp.trim();
    if (typeof parsed.flags['recovery-code'] === 'string') {
      loginBody.recoveryCode = parsed.flags['recovery-code'].trim();
    }

    const loginRes = await client.request<{
      user: { email: string; role: string };
      csrfToken: string;
    }>('/api/v1/auth/login', {
      method: 'POST',
      requireAuth: false,
      body: loginBody,
    });

    const cookie = extractCookieHeader(loginRes.headers);
    if (!cookie) {
      throw new CliError('Server login succeeded but did not issue a session cookie.', {
        exitCode: CliExitCode.ERROR,
        code: 'MISSING_SESSION_COOKIE',
      });
    }

    const expiresInDays =
      typeof parsed.flags['expires-days'] === 'string'
        ? Number.parseInt(parsed.flags['expires-days'], 10)
        : 90;
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
      throw new CliError('--expires-days must be an integer between 1 and 365.', {
        exitCode: CliExitCode.USAGE,
      });
    }

    const label =
      typeof parsed.flags.label === 'string' && parsed.flags.label.trim()
        ? parsed.flags.label.trim()
        : `cli-${new Date().toISOString().slice(0, 10)}`;

    const tokenRes = await client.request<{ token: string }>('/api/v1/auth/tokens', {
      method: 'POST',
      requireAuth: false,
      headers: {
        Cookie: cookie,
        'X-CSRF-Token': loginRes.data.csrfToken,
      },
      body: { label, expiresInDays },
    });

    token = tokenRes.data.token;
    userEmail = loginRes.data.user.email;
    userRole = loginRes.data.user.role;

    // Best-effort revoke of the temporary login cookie session.
    await client
      .request('/api/v1/auth/logout', {
        method: 'POST',
        requireAuth: false,
        headers: {
          Cookie: cookie,
          'X-CSRF-Token': loginRes.data.csrfToken,
        },
      })
      .catch(() => {});
  }

  const creds = loadCredentials(ctx.env);
  creds.activeUrl = url;
  creds.profiles[url] = {
    url,
    token,
    userEmail,
    userRole,
    savedAt: ctx.now().toISOString(),
  };
  const savedPath = saveCredentials(creds, ctx.env);

  // Never print the API token itself!
  printResult(
    ctx,
    { ok: true, url, email: userEmail, role: userRole, credentialsPath: savedPath },
    (val) => `Authenticated to ${val.url} as ${val.email} (${val.role}). Credentials saved (0600) to ${val.credentialsPath}.`,
  );
}

export async function handleLogout(ctx: CliContext, args: readonly string[]): Promise<void> {
  parseCommandArgs(args);
  const auth = resolveAuth(ctx, false);
  const creds = loadCredentials(ctx.env);
  const profile = creds.profiles[auth.url];

  if (profile?.token) {
    try {
      const client = new ApiClient({
        baseUrl: auth.url,
        token: profile.token,
        fetchImpl: ctx.fetchImpl,
        timeoutMs: ctx.timeoutMs,
      });
      await client.request('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // Clear local credentials even if server is already unreachable or token expired.
    }
  }

  delete creds.profiles[auth.url];
  if (creds.activeUrl === auth.url) {
    const remaining = Object.keys(creds.profiles);
    if (remaining.length > 0) creds.activeUrl = remaining[0]!;
    else delete creds.activeUrl;
  }
  saveCredentials(creds, ctx.env);

  printResult(
    ctx,
    { ok: true, url: auth.url, credentialsPath: getCredentialsPath(ctx.env) },
    (val) => `Logged out from ${val.url}.`,
  );
}

export async function handleWhoami(ctx: CliContext, args: readonly string[]): Promise<void> {
  parseCommandArgs(args);
  const client = ApiClient.fromContext(ctx);
  const res = await client.request<{
    user: { id: string; email: string; displayName: string; role: string };
    authMethod: string;
  }>('/api/v1/auth/me');

  printResult(ctx, { url: client.baseUrl, ...res.data }, (val) =>
    `${val.user.email} (${val.user.role}) on ${val.url} via ${val.authMethod}`,
  );
}

export async function handleTokens(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    parseCommandArgs(rest);
    const res = await client.request<{
      items: Array<{ id: string; kind: string; label: string | null; expiresAt: string; lastUsedAt: string | null }>;
    }>('/api/v1/auth/sessions');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'KIND', 'LABEL', 'EXPIRES', 'LAST USED'],
        val.items.map((s) => [s.id, s.kind, s.label ?? '-', s.expiresAt, s.lastUsedAt ?? '-']),
      ),
    );
    return;
  }

  if (sub === 'create') {
    const parsed = parseCommandArgs(rest, { strings: ['label', 'expires-days'] });
    const label = typeof parsed.flags.label === 'string' ? parsed.flags.label.trim() : parsed.positionals[0];
    if (!label) {
      throw new CliError('Provide --label <name> for the new API token.', { exitCode: CliExitCode.USAGE });
    }
    const expiresInDays =
      typeof parsed.flags['expires-days'] === 'string'
        ? Number.parseInt(parsed.flags['expires-days'], 10)
        : 90;
    const res = await client.request<{ token: string; session: { id: string; expiresAt: string } }>(
      '/api/v1/auth/tokens',
      { method: 'POST', body: { label, expiresInDays } },
    );
    printResult(ctx, res.data, (val) =>
      `Created API token ${val.session.id} (expires ${val.session.expiresAt}).\nToken (shown once): ${val.token}`,
    );
    return;
  }

  if (sub === 'revoke' || sub === 'delete') {
    const parsed = parseCommandArgs(rest);
    const id = parsed.positionals[0];
    if (!id) {
      throw new CliError('Usage: meowdeploy tokens revoke <sessionId>', { exitCode: CliExitCode.USAGE });
    }
    await client.request(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    printResult(ctx, { ok: true, id }, (val) => `Revoked session/token '${val.id}'.`);
    return;
  }

  throw new CliError(`Unknown tokens subcommand '${sub}'. Use: list, create, revoke.`, {
    exitCode: CliExitCode.USAGE,
  });
}
