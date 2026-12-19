import { ApiClient } from '../api-client.js';
import { formatTable, printResult } from '../output.js';
import { parseCommandArgs, type CliContext } from '../types.js';

export async function handleStatus(ctx: CliContext, args: readonly string[]): Promise<void> {
  parseCommandArgs(args);
  const client = ApiClient.fromContext(ctx);

  const health = await client.request<{
    status: string;
    version: string;
    platformName: string;
    uptimeSeconds: number;
    modes: Record<string, string>;
    capabilities: Record<string, string>;
    counts: Record<string, number>;
  }>('/api/v1/health/details');

  const ingress = await client
    .request<{
      httpBound: boolean;
      tlsBound: boolean;
      httpsEnabled: boolean;
      routeCount: number;
      httpAddress: { host: string; port: number } | null;
    }>('/api/v1/ingress/status')
    .then((r) => r.data)
    .catch(() => null);

  const processes = await client
    .request<{ items: Array<{ appId: string; status: string; pid: number | null; internalPort: number | null }> }>(
      '/api/v1/processes',
    )
    .then((r) => r.data.items)
    .catch(() => null);

  const payload = {
    url: client.baseUrl,
    health: health.data,
    ingress,
    processes,
  };

  printResult(ctx, payload, (val) => {
    const lines = [
      `${val.health.platformName} v${val.health.version} (${val.health.status}) — ${val.url}`,
      `Uptime: ${val.health.uptimeSeconds}s | Modes: ${Object.entries(val.health.modes).map(([k, v]) => `${k}=${v}`).join(', ')}`,
      `Counts: ${Object.entries(val.health.counts).map(([k, v]) => `${k}=${v}`).join(', ')}`,
      ingress
        ? `Ingress: http=${ingress.httpBound ? `${ingress.httpAddress?.host}:${ingress.httpAddress?.port}` : 'stopped'}, https=${ingress.httpsEnabled ? 'enabled' : 'disabled'}, routes=${ingress.routeCount}`
        : 'Ingress: unavailable',
      '',
      'Capabilities:',
      formatTable(
        ['CAPABILITY', 'STATUS'],
        Object.entries(val.health.capabilities),
      ),
    ];
    if (val.processes && val.processes.length > 0) {
      lines.push(
        '',
        'Managed Processes:',
        formatTable(
          ['APP', 'STATUS', 'PID', 'PORT'],
          val.processes.map((p) => [p.appId, p.status, String(p.pid ?? '-'), String(p.internalPort ?? '-')]),
        ),
      );
    }
    return lines.join('\n');
  });
}
