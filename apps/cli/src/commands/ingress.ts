import { ApiClient } from '../api-client.js';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveDomainId } from './domains.js';

export async function handleIngress(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'status';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'status') {
    parseCommandArgs(rest);
    const res = await client.request<Record<string, unknown>>('/api/v1/ingress/status');
    printResult(ctx, res.data, (val) => JSON.stringify(val, null, 2));
    return;
  }

  if (sub === 'routes') {
    parseCommandArgs(rest);
    const res = await client.request<{
      items: Array<{ id: string; hostname: string; kind: string; applicationId: string }>;
    }>('/api/v1/ingress/routes');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'HOSTNAME', 'KIND', 'APP'],
        val.items.map((r) => [r.id, r.hostname, r.kind, r.applicationId]),
      ),
    );
    return;
  }

  if (sub === 'reload') {
    parseCommandArgs(rest);
    const res = await client.request('/api/v1/ingress/reload', { method: 'POST' });
    printResult(ctx, res.data, () => 'Ingress routes and TLS certificates reloaded.');
    return;
  }

  if (sub === 'external-proxies') {
    parseCommandArgs(rest);
    const res = await client.request<{
      adapters: Array<{ provider: string; installed: boolean; status: string; details: string }>;
      recommendedAction: string;
    }>('/api/v1/ingress/external-proxies');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['PROVIDER', 'INSTALLED', 'STATUS', 'DETAILS'],
        val.adapters.map((a) => [a.provider, a.installed ? 'yes' : 'no', a.status, a.details]),
      ) + `\n\nRecommendation: ${val.recommendedAction}`,
    );
    return;
  }

  if (sub === 'render-config') {
    const parsed = parseCommandArgs(rest, {
      strings: ['provider', 'hostname', 'email'],
      booleans: ['https'],
    });
    const provider = typeof parsed.flags.provider === 'string' ? parsed.flags.provider : parsed.positionals[0];
    const hostname = typeof parsed.flags.hostname === 'string' ? parsed.flags.hostname : parsed.positionals[1];
    if (!provider || !hostname) {
      throw new CliError('Usage: meowdeploy ingress render-config --provider caddy|nginx|traefik --hostname app.example.com', {
        exitCode: CliExitCode.USAGE,
      });
    }
    const res = await client.request<{ config: string }>('/api/v1/ingress/external-proxies/config', {
      query: {
        provider,
        hostname,
        enableHttps: parsed.flags.https !== false,
        ...(typeof parsed.flags.email === 'string' ? { tlsEmail: parsed.flags.email } : {}),
      },
    });
    printResult(ctx, res.data, (val) => val.config);
    return;
  }

  if (sub === 'tls-capabilities') {
    parseCommandArgs(rest);
    const res = await client.request<{
      httpsEnabled: boolean;
      challenges: Array<{ challenge: string; status: string; details: string }>;
    }>('/api/v1/ingress/tls-capabilities');
    printResult(ctx, res.data, (val) =>
      `HTTPS enabled: ${val.httpsEnabled ? 'yes' : 'no'}\n` +
      formatTable(
        ['CHALLENGE', 'STATUS', 'DETAILS'],
        val.challenges.map((c) => [c.challenge, c.status, c.details]),
      ),
    );
    return;
  }

  throw new CliError(
    `Unknown ingress subcommand '${sub}'. Use: status, routes, reload, external-proxies, render-config, tls-capabilities.`,
    { exitCode: CliExitCode.USAGE },
  );
}

export async function handleCerts(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    parseCommandArgs(rest);
    const res = await client.request<{
      items: Array<{ id: string; hostname: string; provider: string; status: string; expiresAt: string | null }>;
    }>('/api/v1/certificates');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'HOSTNAME', 'PROVIDER', 'STATUS', 'EXPIRES'],
        val.items.map((c) => [c.id, c.hostname, c.provider, c.status, c.expiresAt ?? '-']),
      ),
    );
    return;
  }

  if (sub === 'check-expiries') {
    const parsed = parseCommandArgs(rest, { booleans: ['renew'] });
    const res = await client.request('/api/v1/certificates/check-expiries', {
      method: 'POST',
      body: { autoRenew: parsed.flags.renew !== false },
    });
    printResult(ctx, res.data, (val) => JSON.stringify(val, null, 2));
    return;
  }

  if (sub === 'status' || sub === 'finalize' || sub === 'renew' || sub === 'remove') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) throw new CliError(`Usage: meowdeploy certs ${sub} <domainId|hostname>`, { exitCode: CliExitCode.USAGE });
    const domainId = await resolveDomainId(client, ref);

    if (sub === 'status') {
      const res = await client.request(`/api/v1/domains/${encodeURIComponent(domainId)}/certificate`);
      printResult(ctx, res.data, (val) => JSON.stringify(val, null, 2));
      return;
    }
    if (sub === 'remove') {
      await client.request(`/api/v1/domains/${encodeURIComponent(domainId)}/certificate`, { method: 'DELETE' });
      printResult(ctx, { ok: true, domainId }, () => `Removed certificate for '${ref}'.`);
      return;
    }
    const res = await client.request(
      `/api/v1/domains/${encodeURIComponent(domainId)}/certificate/${sub}`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => JSON.stringify(val, null, 2));
    return;
  }

  throw new CliError(
    `Unknown certs subcommand '${sub}'. Use: list, status, finalize, renew, remove, check-expiries.`,
    { exitCode: CliExitCode.USAGE },
  );
}
