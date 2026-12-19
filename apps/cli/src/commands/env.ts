import { ApiClient } from '../api-client.js';
import { loadProjectLink } from '../credentials.js';
import { formatTable, printResult, readAllStdin } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveAppFromFlagOrLink } from './apps.js';

export async function handleEnv(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);
  const link = loadProjectLink(ctx.cwd);

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project', 'env', 'scope'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined,
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const res = await client.request<{
      items: Array<{
        key: string;
        environment: string;
        scope: string;
        isSecret: boolean;
        version: number;
        updatedAt: string;
      }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/env`, {
      query: {
        ...(typeof parsed.flags.env === 'string' ? { environment: parsed.flags.env } : {}),
        ...(typeof parsed.flags.scope === 'string' ? { scope: parsed.flags.scope } : {}),
      },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['KEY', 'ENV', 'SCOPE', 'SECRET', 'VERSION', 'UPDATED'],
        val.items.map((e) => [
          e.key,
          e.environment,
          e.scope,
          e.isSecret ? 'yes (masked)' : 'no',
          String(e.version),
          e.updatedAt,
        ]),
      ),
    );
    return;
  }

  if (sub === 'set') {
    const parsed = parseCommandArgs(rest, {
      strings: ['app', 'project', 'env', 'scope'],
      booleans: ['secret', 'value-stdin'],
    });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined,
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const envName = typeof parsed.flags.env === 'string' ? parsed.flags.env : (link?.environment ?? 'production');
    const scope = typeof parsed.flags.scope === 'string' ? parsed.flags.scope : 'runtime';
    const isSecret = Boolean(parsed.flags.secret);

    const spec = parsed.positionals[0];
    if (!spec) {
      throw new CliError('Usage: meowdeploy env set KEY=value --app <id|slug> [--env production] [--scope runtime|build] [--secret]', {
        exitCode: CliExitCode.USAGE,
      });
    }

    let key: string;
    let value: string;
    if (parsed.flags['value-stdin']) {
      key = spec.trim();
      value = (await readAllStdin(ctx.io.stdin, 32_768)).replace(/\r?\n$/, '');
    } else {
      const eqIdx = spec.indexOf('=');
      if (eqIdx <= 0) {
        throw new CliError('Expected KEY=value format (or pass KEY with --value-stdin).', {
          exitCode: CliExitCode.USAGE,
        });
      }
      key = spec.slice(0, eqIdx).trim();
      value = spec.slice(eqIdx + 1);
    }

    const res = await client.request<{
      variable: { key: string; environment: string; scope: string; isSecret: boolean; version: number };
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/env`, {
      method: 'PUT',
      body: { key, value, environment: envName, scope, isSecret },
    });

    // Never echo back the value!
    printResult(ctx, res.data, (val) =>
      `Set ${val.variable.key} (${val.variable.environment}/${val.variable.scope}, v${val.variable.version}).`,
    );
    return;
  }

  if (sub === 'unset' || sub === 'delete' || sub === 'rm') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project', 'env', 'scope'] });
    const key = parsed.positionals[0];
    if (!key) {
      throw new CliError('Usage: meowdeploy env unset <KEY> --app <id|slug> [--env production] [--scope runtime|build]', {
        exitCode: CliExitCode.USAGE,
      });
    }
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined,
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const envName = typeof parsed.flags.env === 'string' ? parsed.flags.env : (link?.environment ?? 'production');
    const scope = typeof parsed.flags.scope === 'string' ? parsed.flags.scope : 'runtime';

    await client.request(
      `/api/v1/apps/${encodeURIComponent(app.id)}/env/${encodeURIComponent(envName)}/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    );
    printResult(ctx, { ok: true, key, environment: envName, scope }, (val) =>
      `Removed ${val.key} (${val.environment}/${val.scope}).`,
    );
    return;
  }

  throw new CliError(`Unknown env subcommand '${sub}'. Use: list, set, unset.`, {
    exitCode: CliExitCode.USAGE,
  });
}
