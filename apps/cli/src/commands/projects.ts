import { ApiClient } from '../api-client.js';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';

interface ProjectItem {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  defaultEnvironment: string;
  createdAt: string;
}

export async function handleProjects(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['page', 'limit'] });
    const page = typeof parsed.flags.page === 'string' ? Number.parseInt(parsed.flags.page, 10) : 1;
    const limit = typeof parsed.flags.limit === 'string' ? Number.parseInt(parsed.flags.limit, 10) : 50;
    const res = await client.request<{ items: ProjectItem[]; total: number }>('/api/v1/projects', {
      query: { page, limit },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'SLUG', 'NAME', 'ENV', 'CREATED'],
        val.items.map((p) => [p.id, p.slug, p.name, p.defaultEnvironment, p.createdAt]),
      ),
    );
    return;
  }

  if (sub === 'get') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) throw new CliError('Usage: meowdeploy projects get <id|slug>', { exitCode: CliExitCode.USAGE });
    const id = await client.resolveProjectId(ref);
    const res = await client.request<{ project: ProjectItem }>(`/api/v1/projects/${encodeURIComponent(id)}`);
    printResult(ctx, res.data, (val) =>
      `${val.project.name} (${val.project.slug}) [${val.project.id}] — default env: ${val.project.defaultEnvironment}`,
    );
    return;
  }

  if (sub === 'create') {
    const parsed = parseCommandArgs(rest, {
      strings: ['slug', 'name', 'description', 'env'],
    });
    const slug = typeof parsed.flags.slug === 'string' ? parsed.flags.slug.trim() : parsed.positionals[0];
    const name = typeof parsed.flags.name === 'string' ? parsed.flags.name.trim() : (parsed.positionals[1] ?? slug);
    if (!slug || !name) {
      throw new CliError('Usage: meowdeploy projects create --slug <slug> --name <name> [--description <text>]', {
        exitCode: CliExitCode.USAGE,
      });
    }
    const body: Record<string, unknown> = { slug, name };
    if (typeof parsed.flags.description === 'string') body.description = parsed.flags.description;
    if (typeof parsed.flags.env === 'string') body.defaultEnvironment = parsed.flags.env;

    const res = await client.request<{ project: ProjectItem }>('/api/v1/projects', {
      method: 'POST',
      body,
    });
    printResult(ctx, res.data, (val) =>
      `Created project '${val.project.slug}' (${val.project.id}).`,
    );
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    const parsed = parseCommandArgs(rest);
    const ref = parsed.positionals[0];
    if (!ref) throw new CliError('Usage: meowdeploy projects delete <id|slug>', { exitCode: CliExitCode.USAGE });
    const id = await client.resolveProjectId(ref);
    await client.request(`/api/v1/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
    printResult(ctx, { ok: true, id }, (val) => `Deleted project '${val.id}'.`);
    return;
  }

  throw new CliError(`Unknown projects subcommand '${sub}'. Use: list, get, create, delete.`, {
    exitCode: CliExitCode.USAGE,
  });
}
