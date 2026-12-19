import { ApiClient } from '../api-client.js';
import { printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveAppFromFlagOrLink } from './apps.js';

export async function handleLogs(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    strings: ['app', 'project', 'deployment', 'limit', 'level'],
    booleans: ['runtime', 'platform', 'follow'],
    aliases: { '-f': 'follow', '-n': 'limit' },
  });

  const client = ApiClient.fromContext(ctx);
  const limit =
    typeof parsed.flags.limit === 'string' ? Number.parseInt(parsed.flags.limit, 10) : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000) {
    throw new CliError('--limit must be between 1 and 2000.', { exitCode: CliExitCode.USAGE });
  }

  if (parsed.flags.platform) {
    const res = await client.request<{
      items: Array<{ timestamp: string; level: string; component: string; message: string }>;
    }>('/api/v1/logs', {
      query: {
        limit,
        ...(typeof parsed.flags.level === 'string' ? { level: parsed.flags.level } : {}),
      },
    });
    printResult(ctx, res.data, (val) =>
      val.items.map((l) => `${l.timestamp} [${l.level}] ${l.component}: ${l.message}`).join('\n'),
    );
    return;
  }

  if (typeof parsed.flags.deployment === 'string') {
    const depId = parsed.flags.deployment;
    const res = await client.request<{
      items: Array<{ sequence: number; stream: string; line: string; createdAt: string }>;
    }>(`/api/v1/deployments/${encodeURIComponent(depId)}/logs`, {
      query: { limit },
    });
    printResult(ctx, res.data, (val) =>
      val.items.map((l) => `${l.createdAt} [${l.stream}] ${l.line}`).join('\n'),
    );
    return;
  }

  const app = await resolveAppFromFlagOrLink(
    ctx,
    client,
    (typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined) ?? parsed.positionals[0],
    typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
  );

  // Default to runtime process logs for apps if --runtime is set or no deployment exists.
  if (parsed.flags.runtime) {
    const res = await client.request<{
      items: Array<{ timestamp: string; level: string; component: string; message: string }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/process/logs`, { query: { limit } });
    printResult(ctx, res.data, (val) =>
      val.items.map((l) => `${l.timestamp} [${l.level}] ${l.message}`).join('\n'),
    );
    return;
  }

  const deps = await client.request<{ items: Array<{ id: string }> }>(
    `/api/v1/apps/${encodeURIComponent(app.id)}/deployments`,
    { query: { page: 1, limit: 1 } },
  );
  if (deps.data.items.length === 0) {
    const res = await client.request<{
      items: Array<{ timestamp: string; level: string; component: string; message: string }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/process/logs`, { query: { limit } });
    printResult(ctx, res.data, (val) =>
      val.items.map((l) => `${l.timestamp} [${l.level}] ${l.message}`).join('\n'),
    );
    return;
  }

  const latestDepId = deps.data.items[0]!.id;
  if (!parsed.flags.follow || ctx.json) {
    const res = await client.request<{
      items: Array<{ sequence: number; stream: string; line: string; createdAt: string }>;
    }>(`/api/v1/deployments/${encodeURIComponent(latestDepId)}/logs`, { query: { limit } });
    printResult(ctx, res.data, (val) =>
      val.items.map((l) => `${l.createdAt} [${l.stream}] ${l.line}`).join('\n'),
    );
    return;
  }

  // Follow mode (human interactive): stream incrementally until Ctrl-C.
  let afterSequence = 0;
  let stopped = false;
  const onSigint = () => {
    stopped = true;
  };
  process.once('SIGINT', onSigint);
  try {
    while (!stopped) {
      const res = await client.request<{
        items: Array<{ sequence: number; stream: string; line: string; createdAt: string }>;
      }>(`/api/v1/deployments/${encodeURIComponent(latestDepId)}/logs`, {
        query: { afterSequence, limit: 200 },
      });
      for (const l of res.data.items) {
        afterSequence = Math.max(afterSequence, l.sequence);
        ctx.io.stdout(`${l.createdAt} [${l.stream}] ${l.line}\n`);
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
  } finally {
    process.off('SIGINT', onSigint);
  }
}
