import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import tls from 'node:tls';
import type { Logger } from '@meowdeploy/logging';
import { IngressError } from '@meowdeploy/shared';
import {
  buildForwardedHeaders,
  isLoopbackAddress,
  normalizeHostHeader,
  resolveClientIp,
  sanitizeHeaderValue,
  stripHopByHopHeaders,
} from './forwarded-headers.js';
import { BoundedRateLimiter } from './rate-limiter.js';
import { AtomicRouter } from './router.js';
import { serveStaticRequest } from './static-server.js';
import type {
  IngressRoute,
  IngressStatus,
  TlsCertificateBundle,
  UpstreamTarget,
} from './types.js';

export interface IngressProxyServerOptions {
  mode?: 'user_space' | 'existing_proxy' | 'external';
  host?: string;
  port: number;
  tlsPort?: number | null;
  maxBodySizeBytes?: number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  wsIdleTimeoutMs?: number;
  maxConcurrentWebSockets?: number;
  rateLimitMaxPerMinute?: number;
  trustUpstreamProxy?: boolean;
  trustedProxyCidrs?: readonly string[];
  upstreamTlsTerminated?: boolean;
  /** Default: true. Restricts proxy upstream targets to loopback addresses (127.0.0.1 / ::1). */
  loopbackUpstreamsOnly?: boolean;
  /** Duration in ms to temporarily skip a failing upstream target before retrying it. */
  failoverCooldownMs?: number;
  logger?: Logger;
  onReload?: (info: { routeCount: number; staticRouteCount: number }) => void;
}

interface TargetHealthState {
  unhealthyUntilMs: number;
}

interface CompiledCertEntry {
  hostname: string;
  isWildcard: boolean;
  suffix: string | null;
  depth: number;
  context: tls.SecureContext;
}

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

function sendPlainError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(message, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

function sendUpgradeError(socket: net.Socket | tls.TLSSocket, statusCode: number, reason: string): void {
  if (socket.destroyed) return;
  const body = `${reason}\n`;
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body,
  );
  socket.destroy();
}

export class IngressProxyServer {
  private readonly mode: 'user_space' | 'existing_proxy' | 'external';
  private readonly host: string;
  private readonly port: number;
  private readonly tlsPort: number | null;
  private readonly maxBodySizeBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly wsIdleTimeoutMs: number;
  private readonly maxConcurrentWebSockets: number;
  private readonly rateLimitMaxPerMinute: number;
  private readonly trustUpstreamProxy: boolean;
  private readonly trustedProxyCidrs: readonly string[];
  private readonly upstreamTlsTerminated: boolean;
  private readonly loopbackUpstreamsOnly: boolean;
  private readonly failoverCooldownMs: number;
  private readonly logger: Logger | undefined;
  private readonly onReload:
    | ((info: { routeCount: number; staticRouteCount: number }) => void)
    | undefined;

  private readonly router = new AtomicRouter();
  private readonly rateLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxEntries: 10_000 });
  private readonly targetHealth = new Map<string, TargetHealthState>();
  private readonly roundRobinCursor = new Map<string, number>();

  private exactCerts = new Map<string, tls.SecureContext>();
  private wildcardCerts: CompiledCertEntry[] = [];
  private certCount = 0;

  private httpServer: http.Server | null = null;
  private tlsServer: https.Server | null = null;
  private httpAddress: { host: string; port: number } | null = null;
  private tlsAddress: { host: string; port: number } | null = null;

  private readonly activeSockets = new Set<net.Socket | tls.TLSSocket>();
  private activeWebSockets = 0;
  private requestCount = 0;
  private errorCount = 0;
  private bytesIn = 0;
  private bytesOut = 0;
  private lastReloadAt: string | null = null;
  private lastCertReloadAt: string | null = null;
  private closed = false;

  constructor(options: IngressProxyServerOptions) {
    this.mode = options.mode ?? 'user_space';
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    this.tlsPort = options.tlsPort ?? null;
    this.maxBodySizeBytes = options.maxBodySizeBytes ?? 10 * 1024 * 1024;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.wsIdleTimeoutMs = options.wsIdleTimeoutMs ?? 120_000;
    this.maxConcurrentWebSockets = options.maxConcurrentWebSockets ?? 512;
    this.rateLimitMaxPerMinute = options.rateLimitMaxPerMinute ?? 600;
    this.trustUpstreamProxy = options.trustUpstreamProxy ?? false;
    this.trustedProxyCidrs = options.trustedProxyCidrs ?? ['127.0.0.1/32', '::1/128'];
    this.upstreamTlsTerminated = options.upstreamTlsTerminated ?? false;
    this.loopbackUpstreamsOnly = options.loopbackUpstreamsOnly ?? true;
    this.failoverCooldownMs = options.failoverCooldownMs ?? 10_000;
    this.logger = options.logger?.child('ingress');
    this.onReload = options.onReload;
  }

  public async start(): Promise<IngressStatus> {
    if (this.httpServer) return this.getStatus();
    this.closed = false;

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res, false);
    });
    this.configureServer(this.httpServer, false);
    this.httpAddress = await this.listenServer(this.httpServer, this.host, this.port);

    if (this.tlsPort !== null) {
      this.tlsServer = https.createServer(
        {
          minVersion: 'TLSv1.2',
          SNICallback: (servername, cb) => {
            const ctx = this.selectSecureContext(servername);
            if (!ctx) {
              cb(new Error(`No TLS certificate configured for '${servername}'.`));
              return;
            }
            cb(null, ctx);
          },
        },
        (req, res) => {
          void this.handleHttpRequest(req, res, true);
        },
      );
      this.configureServer(this.tlsServer, true);
      this.tlsAddress = await this.listenServer(this.tlsServer, this.host, this.tlsPort);
    }

    this.logger?.info('ingress.started', {
      mode: this.mode,
      httpAddress: this.httpAddress,
      tlsAddress: this.tlsAddress,
      trustUpstreamProxy: this.trustUpstreamProxy,
    });

    return this.getStatus();
  }

  public async stop(drainTimeoutMs = 5_000): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const closePromises: Promise<void>[] = [];
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      this.httpAddress = null;
      srv.closeIdleConnections?.();
      closePromises.push(
        new Promise((resolve) => {
          srv.close(() => resolve());
        }),
      );
    }
    if (this.tlsServer) {
      const srv = this.tlsServer;
      this.tlsServer = null;
      this.tlsAddress = null;
      srv.closeIdleConnections?.();
      closePromises.push(
        new Promise((resolve) => {
          srv.close(() => resolve());
        }),
      );
    }

    const timer = setTimeout(() => {
      for (const socket of this.activeSockets) {
        socket.destroy();
      }
      this.activeSockets.clear();
    }, drainTimeoutMs);
    timer.unref();

    await Promise.allSettled(closePromises);
    clearTimeout(timer);
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();
    this.rateLimiter.dispose();
    this.logger?.info('ingress.stopped', {});
  }

  public reloadRoutes(routes: readonly IngressRoute[]): {
    routeCount: number;
    staticRouteCount: number;
  } {
    for (const route of routes) {
      if (route.kind === 'proxy' && route.targets) {
        for (const target of route.targets) {
          if (this.loopbackUpstreamsOnly && !isLoopbackAddress(target.host)) {
            throw new IngressError(
              `Upstream target '${target.host}:${target.port}' for '${route.hostname}' rejected: only loopback targets are permitted.`,
              { statusCode: 400 },
            );
          }
          if (!Number.isInteger(target.port) || target.port < 1024 || target.port > 65535) {
            throw new IngressError(
              `Upstream target port ${target.port} for '${route.hostname}' must be an unprivileged port (1024–65535).`,
              { statusCode: 400 },
            );
          }
        }
      }
    }

    const snapshot = this.router.swap(routes);
    this.lastReloadAt = snapshot.createdAt;
    const info = {
      routeCount: snapshot.routes.length,
      staticRouteCount: snapshot.routes.filter((r) => r.kind === 'static').length,
    };
    this.onReload?.(info);
    return info;
  }

  public reloadCertificates(bundles: readonly TlsCertificateBundle[]): {
    loaded: number;
    rejected: Array<{ hostname: string; error: string }>;
  } {
    const nextExact = new Map<string, tls.SecureContext>();
    const nextWildcards: CompiledCertEntry[] = [];
    const rejected: Array<{ hostname: string; error: string }> = [];
    let loaded = 0;

    for (const bundle of bundles) {
      const normalized = bundle.hostname.trim().toLowerCase().replace(/\.$/, '');
      try {
        const context = tls.createSecureContext({
          cert: bundle.certPem,
          key: bundle.keyPem,
          minVersion: 'TLSv1.2',
        });
        if (bundle.isWildcard && normalized.startsWith('*.')) {
          const base = normalized.slice(2);
          nextWildcards.push({
            hostname: normalized,
            isWildcard: true,
            suffix: `.${base}`,
            depth: base.split('.').length,
            context,
          });
        } else {
          nextExact.set(normalized, context);
        }
        loaded += 1;
      } catch (err) {
        rejected.push({
          hostname: normalized,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    nextWildcards.sort((a, b) => b.depth - a.depth || (b.suffix?.length ?? 0) - (a.suffix?.length ?? 0));

    // Atomic swap — invalid bundles never tear down existing healthy TLS contexts.
    this.exactCerts = nextExact;
    this.wildcardCerts = nextWildcards;
    this.certCount = loaded;
    this.lastCertReloadAt = new Date().toISOString();

    return { loaded, rejected };
  }

  public listRoutes(): IngressRoute[] {
    return [...this.router.getSnapshot().routes];
  }

  public getStatus(): IngressStatus {
    const tlsBound = this.tlsAddress !== null;
    const httpBound = this.httpAddress !== null;
    return {
      mode: this.mode,
      httpBound,
      tlsBound,
      // Honest HTTPS status: a certificate file on disk alone never enables HTTPS.
      httpsEnabled: tlsBound || this.upstreamTlsTerminated,
      upstreamTlsTerminated: this.upstreamTlsTerminated,
      httpAddress: this.httpAddress,
      tlsAddress: this.tlsAddress,
      routeCount: this.router.getRouteCount(),
      proxyRouteCount: this.router.getProxyRouteCount(),
      staticRouteCount: this.router.getStaticRouteCount(),
      certificateCount: this.certCount,
      activeConnections: this.activeSockets.size,
      activeWebSockets: this.activeWebSockets,
      requestCount: this.requestCount,
      errorCount: this.errorCount,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      lastReloadAt: this.lastReloadAt,
      lastCertReloadAt: this.lastCertReloadAt,
    };
  }

  private selectSecureContext(servername: string): tls.SecureContext | null {
    const host = servername.trim().toLowerCase().replace(/\.$/, '');
    const exact = this.exactCerts.get(host);
    if (exact) return exact;

    for (const entry of this.wildcardCerts) {
      if (entry.suffix && host.endsWith(entry.suffix) && host.length > entry.suffix.length) {
        return entry.context;
      }
    }
    return null;
  }

  private configureServer(server: http.Server | https.Server, isTls: boolean): void {
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.requestTimeout = this.requestTimeoutMs + 5_000;

    server.on('connection', (socket) => {
      this.activeSockets.add(socket);
      socket.once('close', () => {
        this.activeSockets.delete(socket);
      });
    });

    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as net.Socket | tls.TLSSocket, head, isTls);
    });

    server.on('clientError', (_err, socket) => {
      if (!socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      }
    });
  }

  private listenServer(
    server: http.Server | https.Server,
    host: string,
    port: number,
  ): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        reject(
          new IngressError(`Failed to bind ingress listener on ${host}:${port}: ${err.message}`, {
            statusCode: 500,
            cause: err,
          }),
        );
      };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          resolve({ host: addr.address, port: addr.port });
        } else {
          resolve({ host, port });
        }
      });
    });
  }

  private orderTargets(route: IngressRoute): UpstreamTarget[] {
    const targets = route.targets ?? [];
    if (targets.length <= 1) return [...targets];

    const now = Date.now();
    const healthy: UpstreamTarget[] = [];
    const coolingDown: UpstreamTarget[] = [];

    for (const target of targets) {
      const key = `${target.host}:${target.port}`;
      const state = this.targetHealth.get(key);
      if (!state || state.unhealthyUntilMs <= now) {
        healthy.push(target);
      } else {
        coolingDown.push(target);
      }
    }

    const pool = healthy.length > 0 ? healthy : coolingDown;
    const cursor = this.roundRobinCursor.get(route.id) ?? 0;
    const offset = cursor % pool.length;
    this.roundRobinCursor.set(route.id, cursor + 1);

    const ordered: UpstreamTarget[] = [];
    for (let i = 0; i < pool.length; i += 1) {
      ordered.push(pool[(offset + i) % pool.length]!);
    }
    if (healthy.length > 0 && coolingDown.length > 0) {
      ordered.push(...coolingDown);
    }
    return ordered;
  }

  private markTargetUnhealthy(target: UpstreamTarget): void {
    this.targetHealth.set(`${target.host}:${target.port}`, {
      unhealthyUntilMs: Date.now() + this.failoverCooldownMs,
    });
  }

  private markTargetHealthy(target: UpstreamTarget): void {
    this.targetHealth.delete(`${target.host}:${target.port}`);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    isTls: boolean,
  ): Promise<void> {
    this.requestCount += 1;

    const hostInfo = normalizeHostHeader(req.headers.host);
    if (!hostInfo) {
      this.errorCount += 1;
      sendPlainError(res, 400, 'Invalid or missing Host header.');
      return;
    }

    const route = this.router.match(hostInfo.hostname);
    if (!route) {
      this.errorCount += 1;
      sendPlainError(res, 404, `No route configured for host '${hostInfo.hostname}'.`);
      return;
    }

    // Per-client / per-route bounded rate limiting.
    const clientIp = resolveClientIp(req, this.trustUpstreamProxy, this.trustedProxyCidrs);
    const limit = route.rateLimitMaxPerMinute ?? this.rateLimitMaxPerMinute;
    const rl = this.rateLimiter.check(`${route.id}:${clientIp}`, limit);
    if (!rl.allowed) {
      this.errorCount += 1;
      const retryAfter = Math.max(1, Math.ceil((rl.resetAtMs - Date.now()) / 1000));
      sendPlainError(res, 429, 'Rate limit exceeded. Please try again shortly.', {
        'Retry-After': String(retryAfter),
      });
      return;
    }

    if (route.kind === 'static') {
      if (!route.staticConfig) {
        this.errorCount += 1;
        sendPlainError(res, 502, 'Static route is missing configuration.');
        return;
      }
      try {
        const result = await serveStaticRequest(req, res, route.staticConfig, route.customHeaders);
        this.bytesOut += result.bytesOut;
        if (result.statusCode >= 500) this.errorCount += 1;
      } catch (err) {
        this.errorCount += 1;
        this.logger?.warn('ingress.static_error', {
          routeId: route.id,
          hostname: hostInfo.hostname,
          message: err instanceof Error ? err.message : String(err),
        });
        sendPlainError(res, 500, 'Internal Server Error');
      }
      return;
    }

    // Dynamic HTTP reverse proxy route.
    const targets = this.orderTargets(route);
    if (targets.length === 0) {
      this.errorCount += 1;
      sendPlainError(res, 503, 'No healthy upstream target is available for this domain.');
      return;
    }

    const maxBodyBytes = route.maxBodySizeBytes ?? this.maxBodySizeBytes;
    const contentLengthRaw = req.headers['content-length'];
    if (typeof contentLengthRaw === 'string') {
      const declared = Number.parseInt(contentLengthRaw, 10);
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        this.errorCount += 1;
        sendPlainError(res, 413, 'Request body exceeds configured size limit.');
        req.resume();
        return;
      }
    }

    const requestTimeoutMs = route.requestTimeoutMs ?? this.requestTimeoutMs;
    const localPort = isTls ? (this.tlsAddress?.port ?? this.tlsPort) : (this.httpAddress?.port ?? this.port);
    const forwardedHeaders = buildForwardedHeaders({
      req,
      isTls,
      localPort,
      hostHeader: hostInfo.hostHeader,
      trustUpstreamProxy: this.trustUpstreamProxy,
      trustedProxyCidrs: this.trustedProxyCidrs,
    });

    const method = (req.method ?? 'GET').toUpperCase();
    const canRetryFailover = IDEMPOTENT_METHODS.has(method) && targets.length > 1;
    const maxAttempts = canRetryFailover ? targets.length : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const target = targets[attempt]!;
      if (this.loopbackUpstreamsOnly && !isLoopbackAddress(target.host)) {
        this.errorCount += 1;
        sendPlainError(res, 502, 'Upstream target rejected by loopback security policy.');
        return;
      }

      const outcome = await this.forwardSingleAttempt({
        req,
        res,
        route,
        target,
        headers: forwardedHeaders,
        maxBodyBytes,
        requestTimeoutMs,
      });

      if (outcome === 'ok' || outcome === 'aborted' || res.headersSent) {
        return;
      }

      if (outcome === 'payload_too_large') {
        this.errorCount += 1;
        sendPlainError(res, 413, 'Request body exceeds configured size limit.');
        return;
      }

      this.markTargetUnhealthy(target);
      if (outcome === 'timeout') {
        this.errorCount += 1;
        sendPlainError(res, 504, 'Upstream server timed out.');
        return;
      }

      if (attempt === maxAttempts - 1) {
        this.errorCount += 1;
        sendPlainError(res, 502, 'Upstream server is unreachable or returned an invalid response.');
        return;
      }
    }
  }

  private forwardSingleAttempt(params: {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    route: IngressRoute;
    target: UpstreamTarget;
    headers: http.OutgoingHttpHeaders;
    maxBodyBytes: number;
    requestTimeoutMs: number;
  }): Promise<'ok' | 'error' | 'timeout' | 'payload_too_large' | 'aborted'> {
    const { req, res, route, target, headers, maxBodyBytes, requestTimeoutMs } = params;

    return new Promise((resolve) => {
      let settled = false;
      let detachReqListeners = () => {};
      const finish = (status: 'ok' | 'error' | 'timeout' | 'payload_too_large' | 'aborted') => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        detachReqListeners();
        resolve(status);
      };

      const proxyReq = http.request(
        {
          hostname: target.host,
          port: target.port,
          path: req.url ?? '/',
          method: req.method ?? 'GET',
          headers,
          timeout: this.connectTimeoutMs,
        },
        (proxyRes) => {
          const statusCode = proxyRes.statusCode ?? 502;
          if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
            this.markTargetUnhealthy(target);
          } else {
            this.markTargetHealthy(target);
          }

          const respHeaders = stripHopByHopHeaders(proxyRes.headers);
          if (route.customHeaders) {
            for (const [k, v] of Object.entries(route.customHeaders)) {
              const cleanVal = sanitizeHeaderValue(v);
              if (cleanVal !== null && !/[^a-zA-Z0-9-]/.test(k)) {
                respHeaders[k.toLowerCase()] = cleanVal;
              }
            }
          }

          res.writeHead(statusCode, proxyRes.statusMessage, respHeaders);
          proxyRes.on('data', (chunk: Buffer) => {
            this.bytesOut += chunk.length;
          });
          proxyRes.on('error', () => {
            res.destroy();
            finish('error');
          });
          proxyRes.on('end', () => finish('ok'));
          proxyRes.pipe(res);
        },
      );

      const overallTimer = setTimeout(() => {
        proxyReq.destroy(new Error('Request timeout'));
        finish('timeout');
      }, requestTimeoutMs);
      overallTimer.unref();

      let receivedBytes = 0;
      const onData = (chunk: Buffer) => {
        receivedBytes += chunk.length;
        this.bytesIn += chunk.length;
        if (receivedBytes > maxBodyBytes) {
          proxyReq.destroy();
          finish('payload_too_large');
          return;
        }
        if (!proxyReq.write(chunk)) {
          req.pause();
          proxyReq.once('drain', () => req.resume());
        }
      };

      const onEnd = () => {
        if (!proxyReq.destroyed) {
          proxyReq.end();
        }
      };

      const onAborted = () => {
        proxyReq.destroy();
        finish('aborted');
      };

      const onReqError = () => {
        proxyReq.destroy();
        finish('aborted');
      };

      detachReqListeners = () => {
        req.off('aborted', onAborted);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onReqError);
      };

      // If this is a bodyless/already-ended request (e.g., GET retry on failover), finish immediately.
      const method = (req.method ?? 'GET').toUpperCase();
      if (req.readableEnded || (method === 'GET' || method === 'HEAD') && !req.headers['transfer-encoding'] && (!req.headers['content-length'] || req.headers['content-length'] === '0')) {
        req.resume();
        proxyReq.end();
      } else {
        req.on('aborted', onAborted);
        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onReqError);
      }

      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error('Upstream timeout'));
        finish('timeout');
      });

      proxyReq.on('error', (err) => {
        if (settled) return;
        this.logger?.warn('ingress.upstream_error', {
          routeId: route.id,
          hostname: route.hostname,
          target: `${target.host}:${target.port}`,
          message: err.message,
        });
        finish('error');
      });
    });
  }

  private handleUpgrade(
    req: http.IncomingMessage,
    clientSocket: net.Socket | tls.TLSSocket,
    head: Buffer,
    isTls: boolean,
  ): void {
    const hostInfo = normalizeHostHeader(req.headers.host);
    if (!hostInfo) {
      sendUpgradeError(clientSocket, 400, 'Bad Request');
      return;
    }

    const route = this.router.match(hostInfo.hostname);
    if (!route || route.kind !== 'proxy') {
      sendUpgradeError(clientSocket, 404, 'Not Found');
      return;
    }

    const clientIp = resolveClientIp(req, this.trustUpstreamProxy, this.trustedProxyCidrs);
    const limit = route.rateLimitMaxPerMinute ?? this.rateLimitMaxPerMinute;
    if (!this.rateLimiter.check(`${route.id}:${clientIp}`, limit).allowed) {
      sendUpgradeError(clientSocket, 429, 'Too Many Requests');
      return;
    }

    if (this.activeWebSockets >= this.maxConcurrentWebSockets) {
      sendUpgradeError(clientSocket, 503, 'Service Unavailable');
      return;
    }

    const targets = this.orderTargets(route);
    const target = targets[0];
    if (!target) {
      sendUpgradeError(clientSocket, 503, 'Service Unavailable');
      return;
    }
    if (this.loopbackUpstreamsOnly && !isLoopbackAddress(target.host)) {
      sendUpgradeError(clientSocket, 502, 'Bad Gateway');
      return;
    }

    const localPort = isTls ? (this.tlsAddress?.port ?? this.tlsPort) : (this.httpAddress?.port ?? this.port);
    const headers = buildForwardedHeaders({
      req,
      isTls,
      localPort,
      hostHeader: hostInfo.hostHeader,
      trustUpstreamProxy: this.trustUpstreamProxy,
      trustedProxyCidrs: this.trustedProxyCidrs,
      preserveUpgrade: true,
    });

    const proxyReq = http.request({
      hostname: target.host,
      port: target.port,
      path: req.url ?? '/',
      method: req.method ?? 'GET',
      headers,
      timeout: this.connectTimeoutMs,
    });

    let wsTracked = false;
    const releaseWs = () => {
      if (wsTracked) {
        wsTracked = false;
        this.activeWebSockets = Math.max(0, this.activeWebSockets - 1);
      }
    };

    proxyReq.on('upgrade', (proxyRes, upstreamSocket, upstreamHead) => {
      this.markTargetHealthy(target);
      wsTracked = true;
      this.activeWebSockets += 1;

      const lines = [
        `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode ?? 101} ${proxyRes.statusMessage ?? 'Switching Protocols'}`,
      ];
      for (const [key, value] of Object.entries(proxyRes.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            const clean = sanitizeHeaderValue(item);
            if (clean !== null) lines.push(`${key}: ${clean}`);
          }
        } else {
          const clean = sanitizeHeaderValue(value);
          if (clean !== null) lines.push(`${key}: ${clean}`);
        }
      }
      clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);

      if (upstreamHead && upstreamHead.length > 0) {
        this.bytesOut += upstreamHead.length;
        clientSocket.write(upstreamHead);
      }
      if (head && head.length > 0) {
        this.bytesIn += head.length;
        upstreamSocket.write(head);
      }

      clientSocket.setTimeout(this.wsIdleTimeoutMs);
      upstreamSocket.setTimeout(this.wsIdleTimeoutMs);

      const teardown = () => {
        releaseWs();
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      clientSocket.on('timeout', teardown);
      upstreamSocket.on('timeout', teardown);
      clientSocket.on('error', teardown);
      upstreamSocket.on('error', teardown);
      clientSocket.once('end', teardown);
      upstreamSocket.once('end', teardown);
      clientSocket.once('close', teardown);
      upstreamSocket.once('close', teardown);

      clientSocket.on('data', (chunk: Buffer) => {
        this.bytesIn += chunk.length;
      });
      upstreamSocket.on('data', (chunk: Buffer) => {
        this.bytesOut += chunk.length;
      });

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    proxyReq.on('response', (proxyRes) => {
      // Upstream rejected the upgrade (e.g. 401/403/404) — forward cleanly.
      const statusCode = proxyRes.statusCode ?? 502;
      const lines = [`HTTP/1.1 ${statusCode} ${proxyRes.statusMessage ?? ''}`.trim()];
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v === undefined) continue;
        const raw = Array.isArray(v) ? v.join(', ') : v;
        const clean = sanitizeHeaderValue(raw);
        if (clean !== null) lines.push(`${k}: ${clean}`);
      }
      if (!clientSocket.destroyed) {
        clientSocket.write(`${lines.join('\r\n')}\r\nConnection: close\r\n\r\n`);
        proxyRes.pipe(clientSocket);
      }
      proxyRes.once('end', () => {
        if (!clientSocket.destroyed) clientSocket.end();
      });
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy();
      this.markTargetUnhealthy(target);
      sendUpgradeError(clientSocket, 504, 'Gateway Timeout');
    });

    proxyReq.on('error', () => {
      releaseWs();
      this.markTargetUnhealthy(target);
      sendUpgradeError(clientSocket, 502, 'Bad Gateway');
    });

    clientSocket.on('error', () => {
      releaseWs();
      proxyReq.destroy();
    });

    proxyReq.end();
  }
}
