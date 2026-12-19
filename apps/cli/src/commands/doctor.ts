import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getPlatformPaths } from '@meowdeploy/shared';
import { ApiClient, resolveAuth } from '../api-client.js';
import { formatTable, printResult } from '../output.js';
import { CliError, CliExitCode, parseCommandArgs, type CliContext } from '../types.js';

export type DoctorCheckStatus = 'OK' | 'WARN' | 'FAIL' | 'BLOCKED';

export interface DoctorCheck {
  name: string;
  status: DoctorCheckStatus;
  details: string;
  remediation?: string;
}

function probePortBindable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function handleDoctor(ctx: CliContext, args: readonly string[]): Promise<void> {
  parseCommandArgs(args);
  const checks: DoctorCheck[] = [];
  const auth = resolveAuth(ctx, false);
  const publicClient = new ApiClient({
    baseUrl: auth.url,
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.timeoutMs,
  });

  // 1. Platform API liveness
  let apiUp = false;
  try {
    const live = await publicClient.request<{ status: string; version: string }>('/api/v1/health', {
      requireAuth: false,
    });
    apiUp = live.data.status === 'ok';
    checks.push({
      name: 'platform_api',
      status: apiUp ? 'OK' : 'WARN',
      details: `API reachable at ${auth.url} (v${live.data.version}, status: ${live.data.status}).`,
    });
  } catch (err) {
    checks.push({
      name: 'platform_api',
      status: 'FAIL',
      details: `Cannot reach API at ${auth.url}: ${err instanceof Error ? err.message : String(err)}`,
      remediation: 'Start the server with `npm run start:server` or pass `--url <server-url>`.',
    });
  }

  // Authenticated checks if token available and API reachable.
  type HealthDetailsPayload = {
    database: { ok: boolean; integrityErrors: string[]; foreignKeyViolations: number };
    capabilities: Record<string, string>;
    counts: Record<string, number>;
  };

  if (apiUp && auth.token) {
    const authClient = new ApiClient({
      baseUrl: auth.url,
      token: auth.token,
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.timeoutMs,
    });

    let details: HealthDetailsPayload | null = null;
    try {
      const res = await authClient.request<HealthDetailsPayload>('/api/v1/health/details');
      details = res.data;
    } catch (err) {
      checks.push({
        name: 'authentication',
        status: 'FAIL',
        details: `Authenticated check failed: ${err instanceof Error ? err.message : String(err)}`,
        remediation: 'Run `meowdeploy login` to refresh credentials.',
      });
    }

    if (details !== null) {
      // 2. Database integrity
      checks.push({
        name: 'database_integrity',
        status: details.database.ok ? 'OK' : 'FAIL',
        details: details.database.ok
          ? 'SQLite integrity check and foreign keys passed.'
          : `Integrity errors: ${details.database.integrityErrors.join('; ')}; FK violations: ${details.database.foreignKeyViolations}.`,
        ...(details.database.ok
          ? {}
          : { remediation: 'Run `meowdeploy backup verify` and restore a clean backup if needed.' }),
      });

      // 3. Process supervisor / agent
      const supOk = details.capabilities.processSupervisor === 'AVAILABLE';
      checks.push({
        name: 'process_supervisor',
        status: supOk ? 'OK' : 'WARN',
        details: supOk
          ? 'Supervisor agent daemon is connected and responding.'
          : 'Supervisor agent is not connected; server/worker deployments and app controls are unavailable.',
        ...(supOk
          ? {}
          : { remediation: 'Start the supervisor agent (`node packages/process-manager/dist/agent-main.js`).' }),
      });

      // 4. Build runtime availability
      try {
        const rt = await authClient.request<{
          glibcVersion: string | null;
          tools: Array<{ name: string; available: boolean; version: string | null }>;
        }>('/api/v1/runtimes/system');
        const avail = rt.data.tools.filter((t) => t.available).map((t) => t.name);
        checks.push({
          name: 'build_runtimes',
          status: avail.length > 0 ? 'OK' : 'WARN',
          details: `glibc=${rt.data.glibcVersion ?? 'unknown'}; available tools: ${avail.join(', ') || 'none'}.`,
        });
      } catch {
        checks.push({
          name: 'build_runtimes',
          status: 'WARN',
          details: 'Could not query host runtime diagnostics.',
        });
      }

      // 5. Ingress connectivity
      try {
        const ing = await authClient.request<{
          httpBound: boolean;
          tlsBound: boolean;
          httpsEnabled: boolean;
          routeCount: number;
          httpAddress: { host: string; port: number } | null;
        }>('/api/v1/ingress/status');
        checks.push({
          name: 'ingress_proxy',
          status: ing.data.httpBound ? 'OK' : 'WARN',
          details: ing.data.httpBound
            ? `User-space ingress bound at ${ing.data.httpAddress?.host}:${ing.data.httpAddress?.port} (${ing.data.routeCount} route(s), https=${ing.data.httpsEnabled}).`
            : 'User-space ingress listener is not currently bound.',
        });
      } catch {
        checks.push({
          name: 'ingress_proxy',
          status: 'WARN',
          details: 'Ingress status endpoint unavailable.',
        });
      }

      // 6. External reverse proxies
      try {
        const ext = await authClient.request<{
          adapters: Array<{ provider: string; installed: boolean; status: string }>;
        }>('/api/v1/ingress/external-proxies');
        const installed = ext.data.adapters.filter((a) => a.installed);
        checks.push({
          name: 'external_proxies',
          status:
            installed.some((a) => a.status === 'AVAILABLE_WITH_CONFIGURATION')
              ? 'OK'
              : installed.length > 0
                ? 'BLOCKED'
                : 'OK',
          details:
            installed.length === 0
              ? 'No external reverse proxy (caddy/nginx/traefik) installed; using integrated user-space ingress.'
              : installed.map((a) => `${a.provider}=${a.status}`).join(', '),
        });
      } catch {
        checks.push({
          name: 'external_proxies',
          status: 'WARN',
          details: 'Could not inspect external reverse proxies.',
        });
      }

      // 7. Domain configuration
      try {
        const doms = await authClient.request<{
          items: Array<{ dnsStatus: string; routingStatus: string }>;
        }>('/api/v1/domains');
        const verified = doms.data.items.filter((d) => d.dnsStatus === 'verified').length;
        const active = doms.data.items.filter((d) => d.routingStatus === 'active').length;
        checks.push({
          name: 'domains',
          status: 'OK',
          details: `${doms.data.items.length} domain(s) configured (${verified} DNS verified, ${active} actively routed).`,
        });
      } catch {
        checks.push({ name: 'domains', status: 'WARN', details: 'Could not query domains.' });
      }

      // 8. TLS & ACME capabilities
      try {
        const tls = await authClient.request<{
          httpsEnabled: boolean;
          challenges: Array<{ challenge: string; status: string }>;
        }>('/api/v1/ingress/tls-capabilities');
        const http01 = tls.data.challenges.find((c) => c.challenge === 'http-01')?.status;
        checks.push({
          name: 'tls_state',
          status: tls.data.httpsEnabled ? 'OK' : 'BLOCKED',
          details: `httpsEnabled=${tls.data.httpsEnabled}; http-01=${http01 ?? 'unknown'}; DNS-01 available with provider credentials.`,
          ...(tls.data.httpsEnabled
            ? {}
            : {
                remediation:
                  'Configure an upstream HTTPS reverse proxy forwarding to user-space ingress, or enable unprivileged tlsPort with DNS-01 certs.',
              }),
        });
      } catch {
        checks.push({ name: 'tls_state', status: 'WARN', details: 'Could not query TLS capabilities.' });
      }

      // 9. Startup persistence
      try {
        const st = await authClient.request<{
          recommendedMode: string;
          canRecoverAfterReboot: boolean;
          lingerEnabled: boolean | null;
        }>('/api/v1/system/startup');
        checks.push({
          name: 'startup_persistence',
          status: st.data.canRecoverAfterReboot ? 'OK' : 'BLOCKED',
          details: `recommendedMode=${st.data.recommendedMode}; linger=${String(st.data.lingerEnabled)}; rebootRecovery=${st.data.canRecoverAfterReboot}.`,
          ...(st.data.canRecoverAfterReboot
            ? {}
            : {
                remediation: 'An administrator can run `loginctl enable-linger <user>` for reboot recovery.',
              }),
        });
      } catch {
        checks.push({
          name: 'startup_persistence',
          status: 'WARN',
          details: 'Could not query startup persistence capabilities.',
        });
      }
    }
  } else if (apiUp && !auth.token) {
    checks.push({
      name: 'authentication',
      status: 'WARN',
      details: 'No API token configured; skipping authenticated diagnostics.',
      remediation: 'Run `meowdeploy login` to enable full diagnostics.',
    });
  }

  // 10. Local disk permissions & free space on MEOWDEPLOY_HOME
  const paths = getPlatformPaths(ctx.homeDir);
  try {
    const exists = fs.existsSync(paths.root);
    if (!exists) {
      checks.push({
        name: 'disk_permissions',
        status: 'WARN',
        details: `Home directory '${paths.root}' does not exist yet on this machine.`,
      });
    } else {
      fs.accessSync(paths.root, fs.constants.R_OK | fs.constants.W_OK);
      const mode = fs.statSync(paths.root).mode & 0o777;
      let freeMb = 'unknown';
      try {
        const statfs = fs.statfsSync(paths.root);
        freeMb = `${Math.floor((Number(statfs.bavail) * Number(statfs.bsize)) / (1024 * 1024))} MB`;
      } catch {
        // Optional statfs support.
      }
      checks.push({
        name: 'disk_permissions',
        status: (mode & 0o077) === 0 ? 'OK' : 'WARN',
        details: `Writable '${paths.root}' (mode ${mode.toString(8)}, free space: ${freeMb}).`,
        ...((mode & 0o077) === 0
          ? {}
          : { remediation: `Tighten permissions with \`chmod 700 ${paths.root}\`.` }),
      });
    }
  } catch (err) {
    checks.push({
      name: 'disk_permissions',
      status: 'FAIL',
      details: `Insufficient permissions on '${paths.root}': ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 11. Unprivileged ephemeral port availability probe
  const ephemeralOk = await probePortBindable(0, '127.0.0.1');
  checks.push({
    name: 'available_ports',
    status: ephemeralOk ? 'OK' : 'FAIL',
    details: ephemeralOk
      ? 'Loopback unprivileged TCP port binding works without sudo.'
      : 'Unable to bind an unprivileged loopback TCP port.',
  });

  // 12. Backup directory state
  const backupFiles: string[] = [];
  for (const dir of [paths.databaseBackups, paths.backups]) {
    if (fs.existsSync(dir)) {
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith('.db') || f.endsWith('.sqlite') || f.endsWith('.tar.gz')) {
            backupFiles.push(path.join(dir, f));
          }
        }
      } catch {
        // Ignore unreadable backup subdir.
      }
    }
  }
  checks.push({
    name: 'backup_state',
    status: backupFiles.length > 0 ? 'OK' : 'WARN',
    details:
      backupFiles.length > 0
        ? `Found ${backupFiles.length} backup file(s) under ${paths.root}.`
        : 'No database backups found yet.',
    ...(backupFiles.length > 0
      ? {}
      : { remediation: 'Run `meowdeploy backup create` to create an online SQLite backup.' }),
  });

  const hasFailure = checks.some((c) => c.status === 'FAIL');
  const summary = {
    ok: !hasFailure,
    checkedAt: ctx.now().toISOString(),
    checks,
  };

  printResult(ctx, summary, (val) => {
    const lines = [
      formatTable(
        ['CHECK', 'STATUS', 'DETAILS'],
        val.checks.map((c) => [c.name, c.status, c.details]),
      ),
    ];
    const remediations = val.checks.filter((c) => c.remediation);
    if (remediations.length > 0) {
      lines.push('', 'Actionable guidance:');
      for (const r of remediations) {
        lines.push(`- ${r.name}: ${r.remediation}`);
      }
    }
    return lines.join('\n');
  });

  if (hasFailure) {
    throw new CliError('One or more doctor checks failed.', {
      exitCode: CliExitCode.ERROR,
      code: 'DOCTOR_FAILED',
    });
  }
}
