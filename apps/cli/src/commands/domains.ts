import { ApiClient } from '../api-client.js';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveAppFromFlagOrLink } from './apps.js';

interface DomainItem {
  id: string;
  applicationId: string;
  hostname: string;
  environment: string;
  isPrimary: boolean;
  isWildcard: boolean;
  dnsStatus: string;
  routingStatus: string;
  verificationToken: string | null;
}

export async function handleDomains(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project'] });
    const url =
      typeof parsed.flags.app === 'string'
        ? `/api/v1/apps/${encodeURIComponent((await resolveAppFromFlagOrLink(ctx, client, parsed.flags.app, typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined)).id)}/domains`
        : '/api/v1/domains';
    const res = await client.request<{ items: DomainItem[] }>(url);
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'HOSTNAME', 'ENV', 'PRIMARY', 'DNS', 'ROUTING'],
        val.items.map((d) => [
          d.id,
          d.hostname,
          d.environment,
          d.isPrimary ? 'yes' : 'no',
          d.dnsStatus,
          d.routingStatus,
        ]),
      ),
    );
    return;
  }

  if (sub === 'add') {
    const parsed = parseCommandArgs(rest, {
      strings: ['app', 'project', 'env'],
      booleans: ['primary'],
    });
    const hostname = parsed.positionals[0];
    if (!hostname) {
      throw new CliError('Usage: meowdeploy domains add <hostname> --app <id|slug> [--primary] [--env production]', {
        exitCode: CliExitCode.USAGE,
      });
    }
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined,
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const res = await client.request<{ domain: DomainItem }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/domains`,
      {
        method: 'POST',
        body: {
          hostname,
          environment: typeof parsed.flags.env === 'string' ? parsed.flags.env : 'production',
          isPrimary: Boolean(parsed.flags.primary),
        },
      },
    );
    printResult(ctx, res.data, (val) =>
      `Attached domain '${val.domain.hostname}' (${val.domain.id}).\n` +
      (val.domain.verificationToken
        ? `Ownership TXT record: _meowdeploy.${val.domain.hostname.replace(/^\*\./, '')} = ${val.domain.verificationToken}`
        : ''),
    );
    return;
  }

  if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) throw new CliError('Usage: meowdeploy domains remove <id|hostname>', { exitCode: CliExitCode.USAGE });
    const id = await resolveDomainId(client, ref);
    await client.request(`/api/v1/domains/${encodeURIComponent(id)}`, { method: 'DELETE' });
    printResult(ctx, { ok: true, id }, (val) => `Removed domain '${val.id}'.`);
    return;
  }

  if (sub === 'primary') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) throw new CliError('Usage: meowdeploy domains primary <id|hostname>', { exitCode: CliExitCode.USAGE });
    const id = await resolveDomainId(client, ref);
    const res = await client.request<{ domain: DomainItem }>(
      `/api/v1/domains/${encodeURIComponent(id)}/primary`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => `Marked '${val.domain.hostname}' as primary.`);
    return;
  }

  if (sub === 'verify') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) throw new CliError('Usage: meowdeploy domains verify <id|hostname>', { exitCode: CliExitCode.USAGE });
    const id = await resolveDomainId(client, ref);
    const res = await client.request<{
      domain: DomainItem;
      verification: {
        dnsStatus: string;
        ownershipVerified: boolean;
        verificationRecordName: string;
        routingNote: string;
      };
    }>(`/api/v1/domains/${encodeURIComponent(id)}/verify`, { method: 'POST' });
    printResult(ctx, res.data, (val) =>
      `Domain '${val.domain.hostname}' DNS status: ${val.verification.dnsStatus} (ownership: ${val.verification.ownershipVerified ? 'verified' : 'unverified'})\n` +
      `Note: ${val.verification.routingNote}`,
    );
    return;
  }

  throw new CliError(
    `Unknown domains subcommand '${sub}'. Use: list, add, remove, primary, verify.`,
    { exitCode: CliExitCode.USAGE },
  );
}

export async function resolveDomainId(client: ApiClient, idOrHostname: string): Promise<string> {
  const res = await client.request<{ items: DomainItem[] }>('/api/v1/domains');
  const norm = idOrHostname.trim().toLowerCase();
  const match = res.data.items.find((d) => d.id === idOrHostname || d.hostname.toLowerCase() === norm);
  if (!match) {
    throw new CliError(`Domain '${idOrHostname}' was not found.`, {
      exitCode: CliExitCode.ERROR,
      code: 'NOT_FOUND',
    });
  }
  return match.id;
}
