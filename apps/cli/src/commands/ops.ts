import { ApiClient } from '../api-client.js';
import { formatTable, printResult, readAllStdin } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveAppFromFlagOrLink } from './apps.js';

export async function handleJobs(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project'] });
    let appId: string | undefined;
    if (typeof parsed.flags.app === 'string') {
      const app = await resolveAppFromFlagOrLink(
        ctx,
        client,
        parsed.flags.app,
        typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
      );
      appId = app.id;
    }
    const res = await client.request<{
      items: Array<{
        id: string;
        name: string;
        cronExpression: string;
        runAt: string | null;
        timezone: string;
        enabled: boolean;
        lastStatus: string | null;
        nextRunAt: string | null;
      }>;
    }>('/api/v1/jobs', { query: appId ? { applicationId: appId } : {} });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'NAME', 'SCHEDULE', 'TZ', 'ENABLED', 'LAST', 'NEXT'],
        val.items.map((j) => [
          j.id,
          j.name,
          j.runAt ? 'one-off' : j.cronExpression,
          j.timezone,
          j.enabled ? 'yes' : 'no',
          j.lastStatus ?? '-',
          j.nextRunAt ?? '-',
        ]),
      ),
    );
    return;
  }

  if (sub === 'create') {
    const parsed = parseCommandArgs(rest, {
      strings: ['name', 'cron', 'run-at', 'timezone', 'app', 'project', 'overlap', 'retries', 'timeout'],
    });
    const name = typeof parsed.flags.name === 'string' ? parsed.flags.name : '';
    const cmd = parsed.positionals;
    if (!name || cmd.length === 0) {
      throw new CliError(
        'Usage: meowdeploy jobs create --name <name> [--cron "0 * * * *" | --run-at <iso>] [--timezone UTC] -- <cmd> [args...]',
        { exitCode: CliExitCode.USAGE },
      );
    }
    let applicationId: string | null = null;
    if (typeof parsed.flags.app === 'string') {
      applicationId = (
        await resolveAppFromFlagOrLink(
          ctx,
          client,
          parsed.flags.app,
          typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
        )
      ).id;
    }
    const res = await client.request<{ job: { id: string; name: string; nextRunAt: string | null } }>(
      '/api/v1/jobs',
      {
        method: 'POST',
        body: {
          name,
          applicationId,
          ...(typeof parsed.flags.cron === 'string' ? { cronExpression: parsed.flags.cron } : {}),
          ...(typeof parsed.flags['run-at'] === 'string' ? { runAt: parsed.flags['run-at'] } : {}),
          timezone: typeof parsed.flags.timezone === 'string' ? parsed.flags.timezone : 'UTC',
          command: cmd,
          overlapPolicy: parsed.flags.overlap === 'queue' ? 'queue' : 'skip',
          maxRetries:
            typeof parsed.flags.retries === 'string' ? Number.parseInt(parsed.flags.retries, 10) : 0,
          timeoutMs:
            typeof parsed.flags.timeout === 'string'
              ? Number.parseInt(parsed.flags.timeout, 10) * 1000
              : 300_000,
        },
      },
    );
    printResult(
      ctx,
      res.data,
      (val) => `Created job '${val.job.name}' (${val.job.id}), next run: ${val.job.nextRunAt ?? 'none'}.`,
    );
    return;
  }

  if (sub === 'run') {
    const id = rest[0];
    if (!id) throw new CliError('Usage: meowdeploy jobs run <jobId>', { exitCode: CliExitCode.USAGE });
    const res = await client.request<{
      execution: { id: string; status: string; exitCode: number | null; errorMessage: string | null };
    }>(`/api/v1/jobs/${encodeURIComponent(id)}/run`, { method: 'POST' });
    printResult(
      ctx,
      res.data,
      (val) => `Job execution ${val.execution.id}: ${val.execution.status} (exit=${val.execution.exitCode ?? 'n/a'}).`,
    );
    return;
  }

  if (sub === 'toggle') {
    const parsed = parseCommandArgs(rest, { booleans: ['enable', 'disable'] });
    const id = parsed.positionals[0];
    if (!id) throw new CliError('Usage: meowdeploy jobs toggle <jobId> --enable|--disable', { exitCode: CliExitCode.USAGE });
    const enabled = Boolean(parsed.flags.enable) && !parsed.flags.disable;
    const res = await client.request<{ job: { id: string; enabled: boolean } }>(
      `/api/v1/jobs/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: { enabled } },
    );
    printResult(ctx, res.data, (val) => `Job ${val.job.id} enabled=${val.job.enabled}.`);
    return;
  }

  if (sub === 'history') {
    const id = rest[0];
    if (!id) throw new CliError('Usage: meowdeploy jobs history <jobId>', { exitCode: CliExitCode.USAGE });
    const res = await client.request<{
      items: Array<{ id: string; status: string; trigger: string; attempt: number; durationMs: number | null; startedAt: string }>;
    }>(`/api/v1/jobs/${encodeURIComponent(id)}/executions`);
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['EXECUTION', 'STATUS', 'TRIGGER', 'ATTEMPT', 'MS', 'STARTED'],
        val.items.map((e) => [e.id, e.status, e.trigger, String(e.attempt), String(e.durationMs ?? '-'), e.startedAt]),
      ),
    );
    return;
  }

  if (sub === 'delete') {
    const id = rest[0];
    if (!id) throw new CliError('Usage: meowdeploy jobs delete <jobId>', { exitCode: CliExitCode.USAGE });
    const res = await client.request<{ ok: true }>(`/api/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    printResult(ctx, res.data, () => `Deleted job '${id}'.`);
    return;
  }

  throw new CliError(`Unknown jobs subcommand '${sub}'. Use list, create, run, toggle, history, or delete.`, {
    exitCode: CliExitCode.USAGE,
  });
}

export async function handleStorage(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);
  const parsed = parseCommandArgs(rest, {
    strings: ['app', 'project', 'path', 'desc'],
    booleans: ['delete-files'],
  });
  const app = await resolveAppFromFlagOrLink(
    ctx,
    client,
    typeof parsed.flags.app === 'string' ? parsed.flags.app : parsed.positionals[0],
    typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
  );

  if (sub === 'list') {
    const res = await client.request<{
      sharedDir: string;
      items: Array<{ id: string; name: string; relativePath: string; sizeBytes: number; lastMeasuredAt: string | null }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/storage`);
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'NAME', 'PATH', 'BYTES', 'MEASURED'],
        val.items.map((v) => [v.id, v.name, `shared/${v.relativePath}`, String(v.sizeBytes), v.lastMeasuredAt ?? 'never']),
      ),
    );
    return;
  }

  if (sub === 'create') {
    const name = typeof parsed.flags.app === 'string' ? parsed.positionals[0] : parsed.positionals[1];
    if (!name) throw new CliError('Usage: meowdeploy storage create <app> <name> [--path <rel>]', { exitCode: CliExitCode.USAGE });
    const res = await client.request<{ volume: { id: string; name: string; relativePath: string } }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/storage`,
      {
        method: 'POST',
        body: {
          name,
          relativePath: typeof parsed.flags.path === 'string' ? parsed.flags.path : name,
          ...(typeof parsed.flags.desc === 'string' ? { description: parsed.flags.desc } : {}),
        },
      },
    );
    printResult(ctx, res.data, (val) => `Created volume '${val.volume.name}' (shared/${val.volume.relativePath}).`);
    return;
  }

  const volumeId = typeof parsed.flags.app === 'string' ? parsed.positionals[0] : parsed.positionals[1];
  if (!volumeId) {
    throw new CliError(`Usage: meowdeploy storage ${sub} <app> <volumeId>`, { exitCode: CliExitCode.USAGE });
  }

  if (sub === 'measure') {
    const res = await client.request<{ volume: { name: string; sizeBytes: number }; fileCount: number }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/storage/${encodeURIComponent(volumeId)}/measure`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => `${val.volume.name}: ${val.volume.sizeBytes} bytes (${val.fileCount} files).`);
    return;
  }

  if (sub === 'delete') {
    const res = await client.request<{ ok: true; filesDeleted: boolean }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/storage/${encodeURIComponent(volumeId)}`,
      { method: 'DELETE', query: { deleteFiles: parsed.flags['delete-files'] ? 'true' : 'false' } },
    );
    printResult(ctx, res.data, (val) => `Removed volume '${volumeId}' (filesDeleted=${val.filesDeleted}).`);
    return;
  }

  throw new CliError(`Unknown storage subcommand '${sub}'. Use list, create, measure, or delete.`, {
    exitCode: CliExitCode.USAGE,
  });
}

export async function handleMetrics(ctx: CliContext, args: readonly string[]): Promise<void> {
  const client = ApiClient.fromContext(ctx);
  const appArg = args[0];
  if (appArg) {
    const app = await resolveAppFromFlagOrLink(ctx, client, appArg);
    const res = await client.request<{
      latest: { pid: number | null; cpuPercent: number | null; memoryRssBytes: number | null; logBytes: number; restartCount: number } | null;
      limits: { note: string };
    }>(`/api/v1/metrics/apps/${encodeURIComponent(app.id)}`);
    printResult(ctx, res.data, (val) =>
      val.latest
        ? `App ${app.slug}: pid=${val.latest.pid ?? 'none'} cpu=${val.latest.cpuPercent ?? 'n/a'}% rss=${val.latest.memoryRssBytes ?? 0}B logs=${val.latest.logBytes}B restarts=${val.latest.restartCount}\nNote: ${val.limits.note}`
        : `No metrics samples yet for ${app.slug}.`,
    );
    return;
  }

  const res = await client.request<{
    latest: { cpuPercent: number | null; memoryUsedPercent: number; processCount: number; disk: { usedPercent: number } | null };
    limits: { note: string };
  }>('/api/v1/metrics/host');
  printResult(ctx, res.data, (val) =>
    `Host: cpu=${val.latest.cpuPercent ?? 'n/a'}% mem=${val.latest.memoryUsedPercent}% disk=${val.latest.disk?.usedPercent ?? 'n/a'}% procs=${val.latest.processCount}\nNote: ${val.limits.note}`,
  );
}

export async function handleServices(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'probe') {
    const res = await client.request<{
      items: Array<{ engine: string; nativeStatus: string; version: string | null; supportsExternal: boolean }>;
    }>('/api/v1/services/adapters');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ENGINE', 'NATIVE', 'VERSION', 'EXTERNAL'],
        val.items.map((a) => [a.engine, a.nativeStatus, a.version ?? '-', a.supportsExternal ? 'yes' : 'no']),
      ),
    );
    return;
  }

  if (sub === 'list') {
    const res = await client.request<{
      items: Array<{ id: string; name: string; engine: string; mode: string; status: string; lastHealthStatus: string | null }>;
    }>('/api/v1/services');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'NAME', 'ENGINE', 'MODE', 'STATUS', 'HEALTH'],
        val.items.map((s) => [s.id, s.name, s.engine, s.mode, s.status, s.lastHealthStatus ?? '-']),
      ),
    );
    return;
  }

  if (sub === 'create') {
    const parsed = parseCommandArgs(rest, {
      strings: ['name', 'engine', 'mode'],
      booleans: ['url-stdin'],
    });
    const name = typeof parsed.flags.name === 'string' ? parsed.flags.name : '';
    const engine = typeof parsed.flags.engine === 'string' ? parsed.flags.engine : 'sqlite';
    const mode = typeof parsed.flags.mode === 'string' ? parsed.flags.mode : engine === 'sqlite' ? 'native_user_space' : 'external';
    if (!name) throw new CliError('Usage: meowdeploy services create --name <name> --engine sqlite|postgres|redis|external [--url-stdin]', { exitCode: CliExitCode.USAGE });
    const connectionUrl = parsed.flags['url-stdin']
      ? (await readAllStdin(ctx.io.stdin, 2048)).trim()
      : null;
    const res = await client.request<{ service: { id: string; name: string; engine: string; mode: string } }>(
      '/api/v1/services',
      { method: 'POST', body: { name, engine, mode, connectionUrl } },
    );
    printResult(ctx, res.data, (val) => `Created service '${val.service.name}' (${val.service.id}).`);
    return;
  }

  const id = rest[0];
  if (!id) throw new CliError(`Usage: meowdeploy services ${sub} <serviceId>`, { exitCode: CliExitCode.USAGE });

  if (sub === 'health') {
    const res = await client.request<{ healthy: boolean; message: string }>(
      `/api/v1/services/${encodeURIComponent(id)}/health`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => `${val.healthy ? 'HEALTHY' : 'UNHEALTHY'}: ${val.message}`);
    return;
  }

  if (sub === 'backup') {
    const res = await client.request<{ path: string; sizeBytes: number; sha256: string }>(
      `/api/v1/services/${encodeURIComponent(id)}/backup`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => `Backup saved to ${val.path} (${val.sizeBytes} bytes, sha256=${val.sha256.slice(0, 12)}).`);
    return;
  }

  if (sub === 'delete') {
    const res = await client.request<{ ok: true }>(`/api/v1/services/${encodeURIComponent(id)}`, { method: 'DELETE' });
    printResult(ctx, res.data, () => `Deleted service '${id}'.`);
    return;
  }

  throw new CliError(`Unknown services subcommand '${sub}'. Use probe, list, create, health, backup, or delete.`, {
    exitCode: CliExitCode.USAGE,
  });
}

export async function handleNotifications(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    const res = await client.request<{
      items: Array<{ id: string; name: string; kind: string; enabled: boolean; lastStatus: string | null }>;
    }>('/api/v1/notifications');
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'NAME', 'KIND', 'ENABLED', 'LAST STATUS'],
        val.items.map((n) => [n.id, n.name, n.kind, n.enabled ? 'yes' : 'no', n.lastStatus ?? 'never']),
      ),
    );
    return;
  }

  const id = rest[0];
  if (sub === 'test' && id) {
    const res = await client.request<{ sent: boolean; error?: string }>(
      `/api/v1/notifications/${encodeURIComponent(id)}/test`,
      { method: 'POST' },
    );
    printResult(ctx, res.data, (val) => (val.sent ? 'Test alert delivered.' : `Failed: ${val.error ?? 'unknown'}`));
    return;
  }

  if (sub === 'delete' && id) {
    const res = await client.request<{ ok: true }>(`/api/v1/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' });
    printResult(ctx, res.data, () => `Deleted notification channel '${id}'.`);
    return;
  }

  throw new CliError('Usage: meowdeploy notifications <list|test|delete> [id]', { exitCode: CliExitCode.USAGE });
}
