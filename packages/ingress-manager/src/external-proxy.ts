import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationError } from '@meowdeploy/shared';
import type {
  ExternalProxyAdapterStatus,
  ExternalProxyConfigPathStatus,
  ExternalProxyConfigRenderOptions,
  ExternalProxyProvider,
  ExternalProxyReport,
} from './types.js';

const DEFAULT_CONFIG_CANDIDATES: Readonly<Record<ExternalProxyProvider, readonly string[]>> = {
  caddy: [
    '/etc/caddy/Caddyfile',
    '/etc/caddy/conf.d',
    path.join(os.homedir(), '.config/caddy'),
  ],
  nginx: [
    '/etc/nginx/conf.d',
    '/etc/nginx/sites-enabled',
    path.join(os.homedir(), '.config/nginx'),
  ],
  traefik: [
    '/etc/traefik/dynamic',
    '/etc/traefik/traefik.yml',
    path.join(os.homedir(), '.config/traefik'),
  ],
};

function findBinaryInPath(name: string, envPath = process.env.PATH ?? ''): string | null {
  const dirs = [
    ...envPath.split(path.delimiter).filter(Boolean),
    '/usr/local/bin',
    '/usr/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      }
    } catch {
      // Not present or not executable.
    }
  }
  return null;
}

function checkConfigPathWritable(targetPath: string): ExternalProxyConfigPathStatus {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    const parent = path.dirname(resolved);
    try {
      fs.accessSync(parent, fs.constants.W_OK);
      return {
        path: resolved,
        exists: false,
        writable: true,
        reason: 'Path does not exist yet, but parent directory is writable by the current user.',
      };
    } catch {
      return {
        path: resolved,
        exists: false,
        writable: false,
        reason: 'Path does not exist and parent directory is not writable without elevated privileges.',
      };
    }
  }

  try {
    fs.accessSync(resolved, fs.constants.W_OK);
    return { path: resolved, exists: true, writable: true };
  } catch {
    return {
      path: resolved,
      exists: true,
      writable: false,
      reason: 'Current user lacks write permission on this configuration path.',
    };
  }
}

export function detectExternalProxies(options: {
  extraConfigPaths?: readonly string[];
  envPath?: string;
} = {}): ExternalProxyReport {
  const providers: ExternalProxyProvider[] = ['caddy', 'nginx', 'traefik'];
  const adapters: ExternalProxyAdapterStatus[] = [];

  for (const provider of providers) {
    const binaryPath = findBinaryInPath(provider, options.envPath);
    const candidates = [
      ...DEFAULT_CONFIG_CANDIDATES[provider],
      ...(options.extraConfigPaths ?? []),
    ];
    const uniqueCandidates = [...new Set(candidates.map((p) => path.resolve(p)))];
    const pathStatuses = uniqueCandidates.map(checkConfigPathWritable);
    const writableExisting = pathStatuses.filter((p) => p.exists && p.writable);

    if (!binaryPath) {
      adapters.push({
        provider,
        installed: false,
        binaryPath: null,
        status: 'UNSUPPORTED',
        writableConfigPaths: pathStatuses,
        details: `${provider} binary was not found on this host.`,
      });
      continue;
    }

    if (writableExisting.length > 0) {
      adapters.push({
        provider,
        installed: true,
        binaryPath,
        status: 'AVAILABLE_WITH_CONFIGURATION',
        writableConfigPaths: pathStatuses,
        details: `${provider} found at ${binaryPath} with ${writableExisting.length} writable config location(s).`,
        adminInstructions: `Review the generated ${provider} config snippet and reload ${provider} after placing it in a writable include directory.`,
      });
    } else {
      adapters.push({
        provider,
        installed: true,
        binaryPath,
        status: 'BLOCKED_BY_ADMIN_PERMISSIONS',
        writableConfigPaths: pathStatuses,
        details: `${provider} found at ${binaryPath}, but no configuration path is writable by the current unprivileged user. MeowDeploy will not attempt sudo.`,
        adminInstructions: `Ask an administrator to add an include rule pointing to a directory owned by your user, or paste the generated ${provider} snippet manually.`,
      });
    }
  }

  const hasWritable = adapters.some((a) => a.status === 'AVAILABLE_WITH_CONFIGURATION');
  const hasBlocked = adapters.some((a) => a.status === 'BLOCKED_BY_ADMIN_PERMISSIONS');

  const recommendedAction = hasWritable
    ? 'Configure the writable upstream reverse proxy to forward public HTTP/HTTPS traffic to MeowDeploy user-space ingress.'
    : hasBlocked
      ? 'Use MeowDeploy user-space ingress and ask an administrator to configure the existing reverse proxy to forward to it.'
      : 'Use MeowDeploy integrated user-space ingress on an unprivileged port (e.g., 127.0.0.1:8080) behind an upstream tunnel or reverse proxy.';

  return {
    checkedAt: new Date().toISOString(),
    privilegedPortsAvailable: false,
    adapters,
    recommendedAction,
  };
}

const SAFE_CONFIG_HOST_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SAFE_UPSTREAM_HOST_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/i;
const SAFE_EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

function validateRenderOptions(opts: ExternalProxyConfigRenderOptions): {
  hostname: string;
  upstreamHost: string;
  upstreamPort: number;
  maxBodyMb: number;
} {
  const hostname = opts.hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!SAFE_CONFIG_HOST_RE.test(hostname)) {
    throw new ValidationError(
      `Invalid hostname '${opts.hostname}' for reverse proxy configuration rendering.`,
    );
  }
  const upstreamHost = opts.upstreamHost.trim();
  if (!SAFE_UPSTREAM_HOST_RE.test(upstreamHost) || /[\r\n\s;{}]/.test(upstreamHost)) {
    throw new ValidationError('Invalid upstream host for reverse proxy configuration rendering.');
  }
  if (!Number.isInteger(opts.upstreamPort) || opts.upstreamPort < 1024 || opts.upstreamPort > 65535) {
    throw new ValidationError('Upstream port must be an unprivileged integer (1024–65535).');
  }
  if (opts.tlsEmail && !SAFE_EMAIL_RE.test(opts.tlsEmail)) {
    throw new ValidationError('Invalid TLS contact email address.');
  }
  const maxBodyMb = Math.max(1, Math.ceil((opts.maxBodySizeBytes ?? 10 * 1024 * 1024) / (1024 * 1024)));
  return { hostname, upstreamHost, upstreamPort: opts.upstreamPort, maxBodyMb };
}

export function renderExternalProxyConfig(
  provider: ExternalProxyProvider,
  options: ExternalProxyConfigRenderOptions,
): string {
  const { hostname, upstreamHost, upstreamPort, maxBodyMb } = validateRenderOptions(options);
  const upstreamUrl = `http://${upstreamHost}:${upstreamPort}`;
  const enableHttps = options.enableHttps ?? true;

  if (provider === 'caddy') {
    const scheme = enableHttps ? '' : 'http://';
    const tlsLine = options.tlsEmail && enableHttps ? `  tls ${options.tlsEmail}\n` : '';
    return [
      `${scheme}${hostname} {`,
      tlsLine.trimEnd(),
      `  request_body {`,
      `    max_size ${maxBodyMb}MB`,
      `  }`,
      `  reverse_proxy ${upstreamUrl} {`,
      `    header_up Host {host}`,
      `    header_up X-Real-IP {remote_host}`,
      `    header_up X-Forwarded-Proto {scheme}`,
      `  }`,
      `}`,
    ]
      .filter((line) => line !== '')
      .join('\n');
  }

  if (provider === 'nginx') {
    const listenLines = enableHttps
      ? [
          `  listen 443 ssl http2;`,
          `  listen [::]:443 ssl http2;`,
          `  # ssl_certificate     /path/to/fullchain.pem;`,
          `  # ssl_certificate_key /path/to/privkey.pem;`,
        ]
      : [`  listen 80;`, `  listen [::]:80;`];
    return [
      `server {`,
      ...listenLines,
      `  server_name ${hostname};`,
      `  client_max_body_size ${maxBodyMb}m;`,
      ``,
      `  location / {`,
      `    proxy_pass ${upstreamUrl};`,
      `    proxy_http_version 1.1;`,
      `    proxy_set_header Host $host;`,
      `    proxy_set_header X-Real-IP $remote_addr;`,
      `    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`,
      `    proxy_set_header X-Forwarded-Proto $scheme;`,
      `    proxy_set_header X-Forwarded-Host $host;`,
      `    proxy_set_header X-Forwarded-Port $server_port;`,
      `    proxy_set_header Upgrade $http_upgrade;`,
      `    proxy_set_header Connection "upgrade";`,
      `    proxy_read_timeout 60s;`,
      `    proxy_buffering off;`,
      `  }`,
      `}`,
    ].join('\n');
  }

  // Traefik dynamic YAML provider
  const routerName = hostname.replace(/[^a-z0-9]/g, '-').replace(/^-+|-+$/g, '') || 'meowdeploy-app';
  const rule = hostname.startsWith('*.')
    ? `HostRegexp(\`^.+\\.${hostname.slice(2).replace(/\./g, '\\.')}$\`)`
    : `Host(\`${hostname}\`)`;
  return [
    `http:`,
    `  routers:`,
    `    ${routerName}:`,
    `      rule: "${rule}"`,
    `      entryPoints:`,
    `        - ${enableHttps ? 'websecure' : 'web'}`,
    ...(enableHttps ? [`      tls: {}`] : []),
    `      service: ${routerName}-svc`,
    `  services:`,
    `    ${routerName}-svc:`,
    `      loadBalancer:`,
    `        servers:`,
    `          - url: "${upstreamUrl}"`,
  ].join('\n');
}
