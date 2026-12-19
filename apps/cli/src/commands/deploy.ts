import { ApiClient } from '../api-client.js';
import { loadProjectLink } from '../credentials.js';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';
import { resolveAppFromFlagOrLink } from './apps.js';

interface DeploymentItem {
  id: string;
  applicationId: string;
  releaseId: string;
  environment: string;
  state: string;
  sourceType: string;
  branch: string | null;
  commitSha: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

const TERMINAL_STATES = new Set(['READY', 'FAILED', 'CANCELLED', 'ROLLED_BACK', 'STOPPED']);

async function waitForDeployment(
  ctx: CliContext,
  client: ApiClient,
  deploymentId: string,
  timeoutMs: number,
): Promise<DeploymentItem> {
  const deadline = Date.now() + timeoutMs;
  let lastSequence = 0;

  while (Date.now() < deadline) {
    // Stream any new build log lines to stderr in human mode so --json stdout remains clean.
    if (!ctx.json) {
      const logs = await client
        .request<{
          items: Array<{ sequence: number; stream: string; line: string }>;
        }>(`/api/v1/deployments/${encodeURIComponent(deploymentId)}/logs`, {
          query: { afterSequence: lastSequence, limit: 200 },
        })
        .catch(() => null);
      if (logs?.data.items.length) {
        for (const entry of logs.data.items) {
          lastSequence = Math.max(lastSequence, entry.sequence);
          ctx.io.stderr(`[${entry.stream}] ${entry.line}\n`);
        }
      }
    }

    const res = await client.request<{ deployment: DeploymentItem }>(
      `/api/v1/deployments/${encodeURIComponent(deploymentId)}`,
    );
    const dep = res.data.deployment;
    if (TERMINAL_STATES.has(dep.state)) {
      return dep;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }

  throw new CliError(`Timed out waiting for deployment '${deploymentId}'.`, {
    exitCode: CliExitCode.ERROR,
    code: 'DEPLOYMENT_TIMEOUT',
  });
}

export async function handleDeploy(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    strings: ['app', 'project', 'env', 'branch', 'commit', 'wait-timeout'],
    booleans: ['wait'],
  });
  const client = ApiClient.fromContext(ctx);
  const link = loadProjectLink(ctx.cwd);
  const app = await resolveAppFromFlagOrLink(
    ctx,
    client,
    (typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined) ?? parsed.positionals[0],
    typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
  );

  const envName = typeof parsed.flags.env === 'string' ? parsed.flags.env : (link?.environment ?? 'production');
  const body: Record<string, unknown> = { environment: envName };
  if (typeof parsed.flags.branch === 'string') body.branch = parsed.flags.branch;
  if (typeof parsed.flags.commit === 'string') body.commitSha = parsed.flags.commit;

  const triggered = await client.request<{
    deploymentId: string;
    releaseId: string;
    state: string;
  }>(`/api/v1/apps/${encodeURIComponent(app.id)}/deployments`, {
    method: 'POST',
    body,
  });

  const shouldWait = parsed.flags.wait !== false;
  if (!shouldWait) {
    printResult(ctx, triggered.data, (val) =>
      `Queued deployment ${val.deploymentId} (release ${val.releaseId}, state: ${val.state}).`,
    );
    return;
  }

  const waitTimeoutMs =
    typeof parsed.flags['wait-timeout'] === 'string'
      ? Number.parseInt(parsed.flags['wait-timeout'], 10) * 1000
      : 10 * 60 * 1000;
  const finalDep = await waitForDeployment(ctx, client, triggered.data.deploymentId, waitTimeoutMs);

  if (finalDep.state !== 'READY') {
    throw new CliError(
      `Deployment '${finalDep.id}' ended in state '${finalDep.state}'${finalDep.errorMessage ? `: ${finalDep.errorMessage}` : ''}`,
      { exitCode: CliExitCode.ERROR, code: 'DEPLOYMENT_FAILED', details: { deployment: finalDep } },
    );
  }

  printResult(ctx, { deployment: finalDep }, (val) =>
    `Deployment ${val.deployment.id} is READY (release ${val.deployment.releaseId}).`,
  );
}

export async function handleRollback(ctx: CliContext, args: readonly string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    strings: ['app', 'project', 'deployment', 'wait-timeout'],
    booleans: ['wait'],
  });
  const client = ApiClient.fromContext(ctx);
  let targetDeploymentId =
    (typeof parsed.flags.deployment === 'string' ? parsed.flags.deployment : undefined) ??
    parsed.positionals[0];

  if (!targetDeploymentId) {
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined,
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const deps = await client.request<{ items: DeploymentItem[] }>(
      `/api/v1/apps/${encodeURIComponent(app.id)}/deployments`,
      { query: { page: 1, limit: 25 } },
    );
    const candidates = deps.data.items.filter(
      (d) => (d.state === 'READY' || d.state === 'ROLLED_BACK') && d.releaseId !== app.currentReleaseId,
    );
    if (candidates.length === 0) {
      throw new CliError(
        `No previous READY release available to roll back application '${app.slug}'.`,
        { exitCode: CliExitCode.ERROR, code: 'NO_ROLLBACK_TARGET' },
      );
    }
    targetDeploymentId = candidates[0]!.id;
  }

  const res = await client.request<{ deploymentId: string; releaseId: string; state: string }>(
    `/api/v1/deployments/${encodeURIComponent(targetDeploymentId)}/rollback`,
    { method: 'POST' },
  );

  if (parsed.flags.wait === false) {
    printResult(ctx, res.data, (val) =>
      `Queued rollback deployment ${val.deploymentId} (target release ${val.releaseId}).`,
    );
    return;
  }

  const waitTimeoutMs =
    typeof parsed.flags['wait-timeout'] === 'string'
      ? Number.parseInt(parsed.flags['wait-timeout'], 10) * 1000
      : 5 * 60 * 1000;
  const finalDep = await waitForDeployment(ctx, client, res.data.deploymentId, waitTimeoutMs);
  if (finalDep.state !== 'READY' && finalDep.state !== 'ROLLED_BACK') {
    throw new CliError(
      `Rollback deployment '${finalDep.id}' ended in state '${finalDep.state}'${finalDep.errorMessage ? `: ${finalDep.errorMessage}` : ''}`,
      { exitCode: CliExitCode.ERROR, code: 'ROLLBACK_FAILED' },
    );
  }

  printResult(ctx, { deployment: finalDep }, (val) =>
    `Rolled back cleanly via ${val.deployment.id} (release ${val.deployment.releaseId}, state: ${val.deployment.state}).`,
  );
}

export async function handleDeployments(ctx: CliContext, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  const client = ApiClient.fromContext(ctx);

  if (sub === 'rollback') {
    await handleRollback(ctx, rest);
    return;
  }

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project', 'page', 'limit'] });
    const url =
      typeof parsed.flags.app === 'string'
        ? `/api/v1/apps/${encodeURIComponent((await resolveAppFromFlagOrLink(ctx, client, parsed.flags.app, typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined)).id)}/deployments`
        : '/api/v1/deployments';
    const res = await client.request<{ items: DeploymentItem[] }>(url, {
      query: {
        page: typeof parsed.flags.page === 'string' ? Number.parseInt(parsed.flags.page, 10) : 1,
        limit: typeof parsed.flags.limit === 'string' ? Number.parseInt(parsed.flags.limit, 10) : 25,
      },
    });
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['ID', 'RELEASE', 'ENV', 'STATE', 'SOURCE', 'CREATED'],
        val.items.map((d) => [d.id, d.releaseId, d.environment, d.state, d.sourceType, d.createdAt]),
      ),
    );
    return;
  }

  if (sub === 'get') {
    const parsed = parseCommandArgs(rest);
    const id = parsed.positionals[0];
    if (!id) throw new CliError('Usage: meowdeploy deployments get <id>', { exitCode: CliExitCode.USAGE });
    const res = await client.request<{ deployment: DeploymentItem }>(
      `/api/v1/deployments/${encodeURIComponent(id)}`,
    );
    printResult(ctx, res.data, (val) =>
      `${val.deployment.id} — state: ${val.deployment.state}, release: ${val.deployment.releaseId}, env: ${val.deployment.environment}${val.deployment.errorMessage ? `\nError: ${val.deployment.errorMessage}` : ''}`,
    );
    return;
  }

  if (sub === 'events') {
    const parsed = parseCommandArgs(rest);
    const id = parsed.positionals[0];
    if (!id) throw new CliError('Usage: meowdeploy deployments events <id>', { exitCode: CliExitCode.USAGE });
    const res = await client.request<{
      items: Array<{ fromState: string | null; toState: string; reason: string | null; createdAt: string }>;
    }>(`/api/v1/deployments/${encodeURIComponent(id)}/events`);
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['TIME', 'FROM', 'TO', 'REASON'],
        val.items.map((e) => [e.createdAt, e.fromState ?? '-', e.toState, e.reason ?? '-']),
      ),
    );
    return;
  }

  if (sub === 'cancel' || sub === 'retry') {
    const parsed = parseCommandArgs(rest);
    const id = parsed.positionals[0];
    if (!id) throw new CliError(`Usage: meowdeploy deployments ${sub} <id>`, { exitCode: CliExitCode.USAGE });
    const res = await client.request(`/api/v1/deployments/${encodeURIComponent(id)}/${sub}`, {
      method: 'POST',
    });
    printResult(ctx, res.data, () => `Deployment '${id}' ${sub} succeeded.`);
    return;
  }

  if (sub === 'releases') {
    const parsed = parseCommandArgs(rest, { strings: ['app', 'project'] });
    const app = await resolveAppFromFlagOrLink(
      ctx,
      client,
      (typeof parsed.flags.app === 'string' ? parsed.flags.app : undefined) ?? parsed.positionals[0],
      typeof parsed.flags.project === 'string' ? parsed.flags.project : undefined,
    );
    const res = await client.request<{
      items: Array<{ releaseId: string; isCurrent: boolean; canRollback: boolean; state: string | null; builtAt: string | null }>;
    }>(`/api/v1/apps/${encodeURIComponent(app.id)}/releases`);
    printResult(ctx, res.data, (val) =>
      formatTable(
        ['RELEASE', 'CURRENT', 'ROLLBACK', 'STATE', 'BUILT AT'],
        val.items.map((r) => [
          r.releaseId,
          r.isCurrent ? 'yes' : 'no',
          r.canRollback ? 'yes' : 'no',
          r.state ?? '-',
          r.builtAt ?? '-',
        ]),
      ),
    );
    return;
  }

  throw new CliError(
    `Unknown deployments subcommand '${sub}'. Use: list, get, events, cancel, retry, releases, rollback.`,
    { exitCode: CliExitCode.USAGE },
  );
}
