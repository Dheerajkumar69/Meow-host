import { ApiClient } from '../api-client.js';
import { formatTable, printResult, promptLine, readAllStdin } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveAppFromFlagOrLink } from './apps.js';

export async function handleGit(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'credentials';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'credentials' || sub === 'creds') {
    const action = rest[0] ?? 'list';
    const actionArgs = rest.slice(1);

    if (action === 'list') {
      const parsed = parseCommandArgs(actionArgs, { strings: ['provider'] });
      const res = await client.request<{
        items: Array<{
          id: string;
          provider: string;
          label: string;
          username: string | null;
          scopes: string[];
          lastUsedAt: string | null;
        }>;
      }>('/api/v1/git/credentials', {
        query: {
          ...(typeof parsed.flags.provider === 'string'
            ? { provider: parsed.flags.provider }
            : {}),
        },
      });
      printResult(ctx, res.data, (val) =>
        formatTable(
          ['ID', 'PROVIDER', 'LABEL', 'USERNAME', 'SCOPES', 'LAST USED'],
          val.items.map((c) => [
            c.id,
            c.provider,
            c.label,
            c.username ?? '-',
            c.scopes.join(', ') || '-',
            c.lastUsedAt ?? 'never',
          ]),
        ),
      );
      return;
    }

    if (action === 'add') {
      const parsed = parseCommandArgs(actionArgs, {
        strings: ['provider', 'label', 'username', 'api-base-url'],
        booleans: ['token-stdin', 'verify'],
      });
      const provider = typeof parsed.flags.provider === 'string' ? parsed.flags.provider : '';
      const label = typeof parsed.flags.label === 'string' ? parsed.flags.label : '';
      if (!provider || !label) {
        throw new CliError(
          'Usage: meowdeploy git credentials add --provider github|gitlab|bitbucket|generic --label <name> --token-stdin [--username <u>] [--verify]',
          { exitCode: CliExitCode.USAGE },
        );
      }

      let secret: string;
      if (parsed.flags['token-stdin']) {
        secret = (await readAllStdin(ctx.io.stdin, 4096)).replace(/\r?\n$/, '');
      } else if (ctx.nonInteractive) {
        throw new CliError('Pass --token-stdin in non-interactive mode.', {
          exitCode: CliExitCode.USAGE,
        });
      } else {
        secret = (await promptLine(ctx, 'Provider access token: ', { hidden: true })).trim();
      }
      if (secret.length < 6) {
        throw new CliError('Provider token must be at least 6 characters.', {
          exitCode: CliExitCode.USAGE,
        });
      }

      const res = await client.request<{
        credential: { id: string; provider: string; label: string; username: string | null };
        verification: { valid: boolean; username: string | null; warning?: string } | null;
      }>('/api/v1/git/credentials', {
        method: 'POST',
        body: {
          provider,
          label,
          username: typeof parsed.flags.username === 'string' ? parsed.flags.username : null,
          secret,
          apiBaseUrl:
            typeof parsed.flags['api-base-url'] === 'string' ? parsed.flags['api-base-url'] : null,
          verify: Boolean(parsed.flags.verify),
        },
      });
      printResult(ctx, res.data, (val) =>
        `Saved ${val.credential.provider} credential '${val.credential.label}' (${val.credential.id}).${
          val.verification?.warning ? `\nNote: ${val.verification.warning}` : ''
        }`,
      );
      return;
    }

    if (action === 'verify') {
      const id = actionArgs[0];
      if (!id) {
        throw new CliError('Usage: meowdeploy git credentials verify <credentialId>', {
          exitCode: CliExitCode.USAGE,
        });
      }
      const res = await client.request<{
        valid: boolean;
        provider: string;
        username: string | null;
        scopes: string[];
        warning?: string;
        error?: string;
      }>(`/api/v1/git/credentials/${encodeURIComponent(id)}/verify`, { method: 'POST', body: {} });
      printResult(ctx, res.data, (val) =>
        val.valid
          ? `Valid ${val.provider} token (${val.username ?? 'unknown user'}).${
              val.warning ? `\nNote: ${val.warning}` : ''
            }`
          : `Invalid token: ${val.error ?? 'verification failed'}`,
      );
      return;
    }

    if (action === 'remove' || action === 'delete') {
      const id = actionArgs[0];
      if (!id) {
        throw new CliError('Usage: meowdeploy git credentials remove <credentialId>', {
          exitCode: CliExitCode.USAGE,
        });
      }
      const res = await client.request<{ ok: true }>(
        `/api/v1/git/credentials/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      printResult(ctx, res.data, () => `Deleted Git credential '${id}'.`);
      return;
    }

    throw new CliError(
      `Unknown git credentials subcommand '${action}'. Use list, add, verify, or remove.`,
      { exitCode: CliExitCode.USAGE },
    );
  }

  if (sub === 'repos') {
    const parsed = parseCommandArgs(rest, { strings: ['search', 'page', 'api-base-url'] });
    const credentialId = parsed.positionals[0];
    if (!credentialId) {
      throw new CliError('Usage: meowdeploy git repos <credentialId> [--search <q>] [--page <n>]', {
        exitCode: CliExitCode.USAGE,
      });
    }
    const res = await client.request<{
      items: Array<{
        fullName: string;
        defaultBranch: string;
        isPrivate: boolean;
        cloneUrl: string;
      }>;
      page: number;
      hasMore: boolean;
    }>(`/api/v1/git/credentials/${encodeURIComponent(credentialId)}/repositories`, {
      query: {
        ...(typeof parsed.flags.search === 'string' ? { search: parsed.flags.search } : {}),
        ...(typeof parsed.flags.page === 'string' ? { page: parsed.flags.page } : {}),
        ...(typeof parsed.flags['api-base-url'] === 'string'
          ? { apiBaseUrl: parsed.flags['api-base-url'] }
          : {}),
      },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['REPOSITORY', 'DEFAULT BRANCH', 'VISIBILITY', 'CLONE URL'],
        val.items.map((r) => [
          r.fullName,
          r.defaultBranch,
          r.isPrivate ? 'private' : 'public',
          r.cloneUrl,
        ]),
      ),
    );
    return;
  }

  if (sub === 'branches') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      typeof parsed.flags.app === 'string' ? parsed.flags.app : parsed.positionals[0],
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const res = await client.request<{
      source: string;
      items: Array<{ name: string; commitSha: string | null; isProtected: boolean }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/repository/branches`);
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['BRANCH', 'COMMIT', 'PROTECTED'],
        val.items.map((b) => [
          b.name,
          b.commitSha ? b.commitSha.slice(0, 10) : '-',
          b.isProtected ? 'yes' : 'no',
        ]),
      ),
    );
    return;
  }

  throw new CliError(
    `Unknown git subcommand '${sub}'. Use credentials, repos, or branches.`,
    { exitCode: CliExitCode.USAGE },
  );
}

export async function handleWebhooks(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'status';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);
  const parsed = parseCommandArgs(rest, { strings: ['app', 'project', 'limit'] });
  const app = await resolveAppFromFlagOrLink(
    ctx,
    client,
    typeof parsed.flags.app === 'string' ? parsed.flags.app : parsed.positionals[0],
    typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
  );

  if (sub === 'status') {
    const res = await client.request<{
      repository: {
        provider: string;
        remoteUrl: string;
        defaultBranch: string;
        webhookPath: string;
        hasWebhookSecret: boolean;
        autoDeploy: boolean;
        previewEnabled: boolean;
        previewBaseDomain: string | null;
        reportCommitStatus: boolean;
      } | null;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/repository`);
    printResult(ctx, res.data, (val) => {
      if (!val.repository) return `No Git repository connected to '${app.slug}'.`;
      const r = val.repository;
      return [
        `Provider:       ${r.provider}`,
        `Repository:     ${r.remoteUrl}`,
        `Branch:         ${r.defaultBranch}`,
        `Webhook path:   ${r.webhookPath}`,
        `Secret set:     ${r.hasWebhookSecret ? 'yes' : 'no (rotate-secret required)'}`,
        `Push-to-deploy: ${r.autoDeploy ? 'enabled' : 'disabled'}`,
        `PR previews:    ${r.previewEnabled ? 'enabled' : 'disabled'}${r.previewBaseDomain ? ` (*.${r.previewBaseDomain})` : ''}`,
        `Commit status:  ${r.reportCommitStatus ? 'enabled' : 'disabled'}`,
      ].join('\n');
    });
    return;
  }

  if (sub === 'rotate-secret') {
    const res = await client.request<{
      webhookSecret: string;
      webhookPath: string;
      provider: string;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/repository/webhook/rotate-secret`, {
      method: 'POST',
    });
    printResult(ctx, res.data, (val) =>
      `Webhook secret rotated (shown once):\nSecret: ${val.webhookSecret}\nPath:   ${val.webhookPath}`,
    );
    return;
  }

  if (sub === 'rotate-token') {
    const res = await client.request<{ webhookToken: string; webhookPath: string }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/repository/webhook/rotate-token`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => `Webhook URL rotated.\nNew path: ${val.webhookPath}`);
    return;
  }

  if (sub === 'events') {
    const res = await client.request<{
      items: Array<{
        deliveryId: string;
        eventType: string;
        status: string;
        signatureValid: boolean;
        errorMessage: string | null;
        receivedAt: string;
      }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/webhooks/events`, {
      query: { limit: typeof parsed.flags.limit === 'string' ? parsed.flags.limit : '25' },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['RECEIVED', 'EVENT', 'STATUS', 'SIG', 'DELIVERY', 'ERROR'],
        val.items.map((e) => [
          e.receivedAt,
          e.eventType,
          e.status,
          e.signatureValid ? 'valid' : 'invalid',
          e.deliveryId.slice(0, 14),
          e.errorMessage ?? '-',
        ]),
      ),
    );
    return;
  }

  throw new CliError(
    `Unknown webhooks subcommand '${sub}'. Use status, rotate-secret, rotate-token, or events.`,
    { exitCode: CliExitCode.USAGE },
  );
}

export async function handlePreviews(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);
  const parsed = parseCommandArgs(rest, {
    strings: ['app', 'project'],
    booleans: ['active-only'],
  });
  const app = await resolveAppFromFlagOrLink(
    ctx,
    client,
    typeof parsed.flags.app === 'string' ? parsed.flags.app : parsed.positionals[0],
    typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
  );

  if (sub === 'list') {
    const includeClosed = !parsed.flags['active-only'];
    const res = await client.request<{
      items: Array<{
        prNumber: number;
        branch: string;
        commitSha: string | null;
        status: string;
        url: string | null;
        routingNote: string;
        updatedAt: string;
      }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/previews`, {
      query: { includeClosed: includeClosed ? 'true' : 'false' },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['PR', 'BRANCH', 'COMMIT', 'STATUS', 'URL / NOTE', 'UPDATED'],
        val.items.map((p) => [
          `#${p.prNumber}`,
          p.branch,
          p.commitSha ? p.commitSha.slice(0, 8) : '-',
          p.status,
          p.url ?? p.routingNote,
          p.updatedAt,
        ]),
      ),
    );
    return;
  }

  const prArg = typeof parsed.flags.app === 'string' ? parsed.positionals[0] : parsed.positionals[1];
  const prNumber = Number.parseInt(prArg ?? '', 10);
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new CliError(`Usage: meowdeploy previews ${sub} <appId|slug> <prNumber>`, {
      exitCode: CliExitCode.USAGE,
    });
  }

  if (sub === 'redeploy') {
    const res = await client.request<{ deploymentId: string; releaseId: string; state: string }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/previews/${prNumber}/redeploy`,
      { method: 'POST' },
    );
    printResult(
      ctx,
      res.data,
      (val) => `Queued PR #${prNumber} preview redeploy: ${val.deploymentId} (${val.state}).`,
    );
    return;
  }

  if (sub === 'cleanup' || sub === 'remove') {
    const res = await client.request<{
      cleaned: boolean;
      processStopped: boolean;
      releaseRemoved: boolean;
      removedDomains: string[];
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/previews/${prNumber}`, {
      method: 'DELETE',
    });
    printResult(
      ctx,
      res.data,
      (val) =>
        `Cleaned up PR #${prNumber} preview (processStopped=${val.processStopped}, releaseRemoved=${val.releaseRemoved}, removedDomains=${val.removedDomains.length}).`,
    );
    return;
  }

  throw new CliError(
    `Unknown previews subcommand '${sub}'. Use list, redeploy, or cleanup.`,
    { exitCode: CliExitCode.USAGE },
  );
}
