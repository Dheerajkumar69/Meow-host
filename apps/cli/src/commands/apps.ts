import { ApiClient } from '../api-client.js';
import { loadProjectLink } from '../credentials.js';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';

interface AppItem {
  id: string;
  projectId: string;
  slug: string;
  name: string;
  type: string;
  status: string;
  currentReleaseId: string | null;
  createdAt: string;
}

export async function resolveAppFromFlagOrLink(
  ctx: CliContext,
  client: ApiClient,
  explicitRef?: string,
  explicitProjectRef?: string,
): Promise<AppItem> {
  const link = loadProjectLink(ctx.cwd);
  const ref = explicitRef ?? link?.appId ?? link?.appSlug;
  if (!ref) {
    throw new CliError(
      'No application specified. Pass --app <id|slug> or run \'meowdeploy init --app <slug>\'.',
      { exitCode: CliExitCode.USAGE, code: 'MISSING_APP' },
    );
  }
  const projectRef = explicitProjectRef ?? link?.projectId ?? link?.projectSlug;
  const projectId = projectRef ? await client.resolveProjectId(projectRef) : undefined;
  return (await client.resolveApp(ref, projectId)) as AppItem;
}

export async function handleApps(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['project', 'page', 'limit'] });
    const projectId =
      typeof parsed.flags.project === 'string'
        ? await client.resolveProjectId(parsed.flags.project)
        : undefined;
    const res = await client.request<{ items: AppItem[]; total: number }>('/api/v1/apps', {
      query: {
        ...(projectId ? { projectId } : {}),
        page: typeof parsed.flags.page === 'string' ? Number.parseInt(parsed.flags.page, 10) : 1,
        limit: typeof parsed.flags.limit === 'string' ? Number.parseInt(parsed.flags.limit, 10) : 50,
      },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'SLUG', 'NAME', 'TYPE', 'STATUS', 'RELEASE'],
        val.items.map((a) => [
          a.id,
          a.slug,
          a.name,
          a.type,
          a.status,
          a.currentReleaseId ?? '-',
        ]),
      ),
    );
    return;
  }

  if (sub === 'get') {
    const parsed = parseCommandArgs(rest, { strings: ['project'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      parsed.positionals[0],
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const res = await client.request<{ application: AppItem }>(`/api/v1/apps/${encodeURIComponent(app.id)}`);
    printResult(ctx, res.data, (val) =>
      `${val.application.name} (${val.application.slug}) [${val.application.id}] — ${val.application.type}, status: ${val.application.status}, release: ${val.application.currentReleaseId ?? 'none'}`,
    );
    return;
  }

  if (sub === 'create') {
    const parsed = parseCommandArgs(rest, {
      strings: ['project', 'slug', 'name', 'type', 'root', 'install', 'build', 'start', 'output'],
    });
    const link = loadProjectLink(ctx.cwd);
    const projectRef =
      typeof parsed.flags.project === 'string'
        ? parsed.flags.project.trim()
        : (link?.projectId ?? link?.projectSlug);
    if (!projectRef) {
      throw new CliError('Usage: meowdeploy apps create --project <id|slug> --slug <slug> --name <name> [--type server|static|worker]', {
        exitCode: CliExitCode.USAGE,
      });
    }
    const projectId = await client.resolveProjectId(projectRef);
    const slug = typeof parsed.flags.slug === 'string' ? parsed.flags.slug.trim() : parsed.positionals[0];
    const name = typeof parsed.flags.name === 'string' ? parsed.flags.name.trim() : (parsed.positionals[1] ?? slug);
    if (!slug || !name) {
      throw new CliError('Both --slug and --name are required.', { exitCode: CliExitCode.USAGE });
    }

    const body: Record<string, unknown> = {
      projectId,
      slug,
      name,
      type: typeof parsed.flags.type === 'string' ? parsed.flags.type : 'server',
    };
    if (typeof parsed.flags.root === 'string') body.rootDirectory = parsed.flags.root;
    if (typeof parsed.flags.install === 'string') body.installCommand = parsed.flags.install;
    if (typeof parsed.flags.build === 'string') body.buildCommand = parsed.flags.build;
    if (typeof parsed.flags.start === 'string') body.startCommand = parsed.flags.start;
    if (typeof parsed.flags.output === 'string') body.outputDirectory = parsed.flags.output;

    const res = await client.request<{ application: AppItem }>('/api/v1/apps', {
      method: 'POST',
      body,
    });
    printResult(ctx, res.data, (val) =>
      `Created ${val.application.type} application '${val.application.slug}' (${val.application.id}).`,
    );
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    const parsed = parseCommandArgs(rest, { strings: ['project'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      parsed.positionals[0],
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    await client.request(`/api/v1/apps/${encodeURIComponent(app.id)}`, { method: 'DELETE' });
    printResult(ctx, { ok: true, id: app.id }, (val) => `Deleted application '${val.id}'.`);
    return;
  }

  if (sub === 'start' || sub === 'stop' || sub === 'restart') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project', 'timeout'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      (typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined) ?? parsed.positionals[0],
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const body: Record<string, unknown> = {};
    if (typeof parsed.flags.timeout === 'string') {
      const ms = Number.parseInt(parsed.flags.timeout, 10);
      if (Number.isInteger(ms) && ms >= 100) body.gracefulTimeoutMs = ms;
    }
    const res = await client.request(`/api/v1/apps/${encodeURIComponent(app.id)}/${sub}`, {
      method: 'POST',
      ...(Object.keys(body).length > 0 ? { body } : {}),
    });
    printResult(ctx, res.data, () => `Executed '${sub}' for application '${app.slug}' (${app.id}).`);
    return;
  }

  if (sub === 'detect') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      (typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined) ?? parsed.positionals[0],
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const res = await client.request(`/api/v1/apps/${encodeURIComponent(app.id)}/detect`, {
      method: 'POST',
    });
    printResult(ctx, res.data, (val) => JSON.stringify(val, null, 2));
    return;
  }

  throw new CliError(
    `Unknown apps subcommand '${sub}'. Use: list, get, create, delete, start, stop, restart, detect.`,
    { exitCode: CliExitCode.USAGE },
  );
}
