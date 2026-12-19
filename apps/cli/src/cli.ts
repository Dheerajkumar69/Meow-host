import { getDefaultHomeDir } from '@meowdeploy/shared';
import { handleApps } from './commands/apps.js';
import { handleLogin, handleLogout, handleTokens, handleWhoami } from './commands/auth.js';
import { handleBackup } from './commands/backup.js';
import { handleDeploy, handleDeployments, handleRollback } from './commands/deploy.js';
import { handleDoctor } from './commands/doctor.js';
import { handleDomains } from './commands/domains.js';
import { handleEnv } from './commands/env.js';
import { handleGit, handlePreviews, handleWebhooks } from './commands/git.js';
import { handleCerts, handleIngress } from './commands/ingress.js';
import { handleInit } from './commands/init.js';
import { handleLogs } from './commands/logs.js';
import {
  handleJobs,
  handleMetrics,
  handleNotifications,
  handleServices,
  handleStorage,
} from './commands/ops.js';
import { handleProjects } from './commands/projects.js';
import { handleStatus } from './commands/status.js';
import { handleUpdate } from './commands/update.js';
import {
  CLI_VERSION,
  CliError,
  CliExitCode,
  type CliContext,
  type CliIo,
} from './types.js';

const HELP_TEXT = `MeowDeploy CLI v${CLI_VERSION} — no-sudo, no-Docker self-hosted deployment platform

Usage:
  meowdeploy [global options] <command> [subcommand] [options]

Global options:
  --url <url>             API server URL (default: env MEOWDEPLOY_URL or saved profile)
  --json                  Output machine-readable JSON only to stdout
  --non-interactive       Disable interactive prompts (fail if input missing)
  --home <dir>            Local MeowDeploy home dir (for doctor/backup)
  --timeout <ms>          API request timeout in ms (default: 30000)
  --allow-insecure-http   Allow plaintext http:// to non-loopback hosts
  -v, --version           Print CLI version
  -h, --help              Show help

Commands:
  login                   Authenticate and store an API token securely (0600)
  logout                  Revoke current session and remove saved profile
  whoami                  Display current authenticated user
  tokens <list|create|revoke>
  init                    Link current directory via .meowdeploy.json
  projects <list|get|create|delete>
  apps <list|get|create|delete|start|stop|restart|detect>
  deploy                  Trigger deployment (waits for READY by default)
  deployments <list|get|events|cancel|retry|releases|rollback>
  rollback                Roll back to a previous READY release
  logs                    View deployment, runtime (--runtime), or platform (--platform) logs
  domains <list|add|remove|primary|verify>
  env <list|set|unset>    Manage scoped build/runtime environment variables
  git <credentials|repos|branches>   Manage Git provider tokens, repos, and branches
  webhooks <status|rotate-secret|rotate-token|events>   Manage repo webhooks
  previews <list|redeploy|cleanup>   Manage PR preview deployments
  jobs <list|create|run|toggle|history|delete>   Manage internal cron & one-off jobs
  storage <list|create|measure|delete>   Manage persistent shared/ volumes
  metrics [appId]         Inspect host or per-app /proc & disk metrics
  services <probe|list|create|health|backup|delete>   Manage DB/service adapters
  notifications <list|test|delete>   Manage alert channels
  ingress <status|routes|reload|external-proxies|render-config|tls-capabilities>
  certs <list|status|finalize|renew|remove|check-expiries>
  status                  Show unified platform health, capabilities, and processes
  doctor                  Run 12-check actionable platform diagnostics
  backup <create|list|verify|restore|prune|export>   Verified DB, volume & full backups
  update <status|check|apply|rollback>   Verify, apply, and roll back signed releases
`;

export interface RunCliOptions {
  io?: Partial<CliIo>;
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const GLOBAL_STRING_FLAGS = new Set(['--url', '--home', '--timeout']);
const GLOBAL_BOOL_FLAGS = new Set([
  '--json',
  '--non-interactive',
  '--allow-insecure-http',
  '--help',
  '-h',
  '--version',
  '-v',
]);

function extractGlobalFlags(argv: readonly string[]): {
  globals: {
    url?: string;
    home?: string;
    timeoutMs: number;
    json: boolean;
    nonInteractive: boolean;
    allowInsecureHttp: boolean;
    help: boolean;
    version: boolean;
  };
  rest: string[];
} {
  const globals: {
    url?: string;
    home?: string;
    timeoutMs: number;
    json: boolean;
    nonInteractive: boolean;
    allowInsecureHttp: boolean;
    help: boolean;
    version: boolean;
  } = {
    timeoutMs: 30_000,
    json: false,
    nonInteractive: false,
    allowInsecureHttp: false,
    help: false,
    version: false,
  };
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      rest.push(...argv.slice(i));
      break;
    }

    if (GLOBAL_BOOL_FLAGS.has(token)) {
      if (token === '--json') globals.json = true;
      else if (token === '--non-interactive') globals.nonInteractive = true;
      else if (token === '--allow-insecure-http') globals.allowInsecureHttp = true;
      else if (token === '--help' || token === '-h') globals.help = true;
      else if (token === '--version' || token === '-v') globals.version = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flagName = eqIdx === -1 ? token : token.slice(0, eqIdx);
    if (GLOBAL_STRING_FLAGS.has(flagName)) {
      const value = eqIdx === -1 ? argv[i + 1] : token.slice(eqIdx + 1);
      if (value === undefined) {
        throw new CliError(`Global flag '${flagName}' requires a value.`, {
          exitCode: CliExitCode.USAGE,
        });
      }
      if (eqIdx === -1) i += 1;
      if (flagName === '--url') globals.url = value;
      else if (flagName === '--home') globals.home = value;
      else if (flagName === '--timeout') {
        const ms = Number.parseInt(value, 10);
        if (!Number.isInteger(ms) || ms < 500 || ms > 600_000) {
          throw new CliError('--timeout must be an integer between 500 and 600000 ms.', {
            exitCode: CliExitCode.USAGE,
          });
        }
        globals.timeoutMs = ms;
      }
      continue;
    }

    rest.push(token);
  }

  return { globals, rest };
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io: CliIo = {
    stdout: options.io?.stdout ?? ((text) => process.stdout.write(text)),
    stderr: options.io?.stderr ?? ((text) => process.stderr.write(text)),
    stdin: options.io?.stdin ?? process.stdin,
    isTTY: options.io?.isTTY ?? Boolean(process.stdin.isTTY),
  };
  const env = options.env ?? process.env;
  let jsonMode = false;

  try {
    const { globals, rest } = extractGlobalFlags(argv);
    jsonMode = globals.json;

    if (globals.version) {
      if (globals.json) io.stdout(`${JSON.stringify({ version: CLI_VERSION })}\n`);
      else io.stdout(`${CLI_VERSION}\n`);
      return CliExitCode.OK;
    }

    if (globals.help || rest.length === 0) {
      io.stdout(HELP_TEXT);
      return globals.help ? CliExitCode.OK : CliExitCode.USAGE;
    }

    const command = rest[0]!;
    const subArgs = rest.slice(1);
    const ctx: CliContext = {
      io,
      env,
      cwd: options.cwd ?? process.cwd(),
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      json: globals.json,
      nonInteractive: globals.nonInteractive,
      allowInsecureHttp: globals.allowInsecureHttp,
      timeoutMs: globals.timeoutMs,
      serverUrlOverride: globals.url,
      homeDir: globals.home ?? env.MEOWDEPLOY_HOME?.trim() ?? getDefaultHomeDir(env),
      now: options.now ?? (() => new Date()),
    };

    switch (command) {
      case 'login':
        await handleLogin(ctx, subArgs);
        break;
      case 'logout':
        await handleLogout(ctx, subArgs);
        break;
      case 'whoami':
        await handleWhoami(ctx, subArgs);
        break;
      case 'tokens':
        await handleTokens(ctx, subArgs);
        break;
      case 'init':
        await handleInit(ctx, subArgs);
        break;
      case 'projects':
        await handleProjects(ctx, subArgs);
        break;
      case 'apps':
        await handleApps(ctx, subArgs);
        break;
      case 'deploy':
        await handleDeploy(ctx, subArgs);
        break;
      case 'deployments':
        await handleDeployments(ctx, subArgs);
        break;
      case 'rollback':
        await handleRollback(ctx, subArgs);
        break;
      case 'logs':
        await handleLogs(ctx, subArgs);
        break;
      case 'domains':
        await handleDomains(ctx, subArgs);
        break;
      case 'env':
        await handleEnv(ctx, subArgs);
        break;
      case 'git':
        await handleGit(ctx, subArgs);
        break;
      case 'webhooks':
        await handleWebhooks(ctx, subArgs);
        break;
      case 'previews':
        await handlePreviews(ctx, subArgs);
        break;
      case 'jobs':
        await handleJobs(ctx, subArgs);
        break;
      case 'storage':
        await handleStorage(ctx, subArgs);
        break;
      case 'metrics':
        await handleMetrics(ctx, subArgs);
        break;
      case 'services':
        await handleServices(ctx, subArgs);
        break;
      case 'notifications':
        await handleNotifications(ctx, subArgs);
        break;
      case 'ingress':
        await handleIngress(ctx, subArgs);
        break;
      case 'certs':
      case 'certificates':
        await handleCerts(ctx, subArgs);
        break;
      case 'status':
        await handleStatus(ctx, subArgs);
        break;
      case 'doctor':
        await handleDoctor(ctx, subArgs);
        break;
      case 'backup':
        await handleBackup(ctx, subArgs);
        break;
      case 'update':
        await handleUpdate(ctx, subArgs);
        break;
      default:
        throw new CliError(`Unknown command '${command}'. Run 'meowdeploy --help' for usage.`, {
          exitCode: CliExitCode.USAGE,
          code: 'UNKNOWN_COMMAND',
        });
    }

    return CliExitCode.OK;
  } catch (err) {
    if (err instanceof CliError) {
      if (jsonMode) {
        io.stderr(
          `${JSON.stringify({
            error: {
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          })}\n`,
        );
      } else {
        io.stderr(`Error (${err.code}): ${err.message}\n`);
      }
      return err.exitCode;
    }

    const message = err instanceof Error ? err.message : String(err);
    if (jsonMode) {
      io.stderr(`${JSON.stringify({ error: { code: 'INTERNAL_ERROR', message } })}\n`);
    } else {
      io.stderr(`Unexpected error: ${message}\n`);
    }
    return CliExitCode.ERROR;
  }
}
