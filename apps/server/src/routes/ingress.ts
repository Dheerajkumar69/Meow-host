import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  detectExternalProxies,
  renderExternalProxyConfig,
} from '@meowdeploy/ingress-manager';
import { CapabilityError, CapabilityStatusSchema } from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';

const IngressStatusSchema = z.object({
  mode: z.enum(['user_space', 'existing_proxy', 'external']),
  httpBound: z.boolean(),
  tlsBound: z.boolean(),
  httpsEnabled: z.boolean(),
  upstreamTlsTerminated: z.boolean(),
  httpAddress: z.object({ host: z.string(), port: z.number() }).nullable(),
  tlsAddress: z.object({ host: z.string(), port: z.number() }).nullable(),
  routeCount: z.number(),
  proxyRouteCount: z.number(),
  staticRouteCount: z.number(),
  certificateCount: z.number(),
  activeConnections: z.number(),
  activeWebSockets: z.number(),
  requestCount: z.number(),
  errorCount: z.number(),
  bytesIn: z.number(),
  bytesOut: z.number(),
  lastReloadAt: z.string().nullable(),
  lastCertReloadAt: z.string().nullable(),
});

const IngressRouteSchema = z.object({
  id: z.string(),
  domainId: z.string().optional(),
  applicationId: z.string(),
  hostname: z.string(),
  isWildcard: z.boolean(),
  kind: z.enum(['proxy', 'static']),
  targets: z
    .array(
      z.object({
        host: z.string(),
        port: z.number(),
        weight: z.number().optional(),
      }),
    )
    .optional(),
  staticConfig: z
    .object({
      rootDir: z.string(),
      spaFallback: z.boolean().optional(),
    })
    .optional(),
});

const ExternalProxyReportSchema = z.object({
  checkedAt: z.string(),
  privilegedPortsAvailable: z.literal(false),
  adapters: z.array(
    z.object({
      provider: z.enum(['caddy', 'nginx', 'traefik']),
      installed: z.boolean(),
      binaryPath: z.string().nullable(),
      status: CapabilityStatusSchema,
      writableConfigPaths: z.array(
        z.object({
          path: z.string(),
          exists: z.boolean(),
          writable: z.boolean(),
          reason: z.string().optional(),
        }),
      ),
      details: z.string(),
      adminInstructions: z.string().optional(),
    }),
  ),
  recommendedAction: z.string(),
});

const TlsCapabilityReportSchema = z.object({
  checkedAt: z.string(),
  httpsListenerBound: z.boolean(),
  upstreamTlsTerminated: z.boolean(),
  httpsEnabled: z.boolean(),
  acmeDirectoryUrl: z.string(),
  challenges: z.array(
    z.object({
      challenge: z.enum(['dns-01', 'http-01', 'tls-alpn-01', 'upstream_tls']),
      status: CapabilityStatusSchema,
      details: z.string(),
      adminInstructions: z.string().optional(),
    }),
  ),
});

export function registerIngressRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/v1/ingress/status',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['ingress'],
        summary: 'Get live user-space ingress proxy status and metrics',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: IngressStatusSchema,
        },
      },
    },
    async () => {
      if (!ctx.ingressManager) {
        throw new CapabilityError(
          'ingress_proxy',
          'User-space ingress proxy is not attached to this API server.',
        );
      }
      return ctx.ingressManager.getStatus();
    },
  );

  typed.get(
    '/api/v1/ingress/routes',
    {
      preHandler: [guards.requirePermission('domains:read')],
      schema: {
        tags: ['ingress'],
        summary: 'List active ingress routes currently loaded in the reverse proxy',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ items: z.array(IngressRouteSchema) }),
        },
      },
    },
    async () => {
      if (!ctx.ingressManager) {
        throw new CapabilityError(
          'ingress_proxy',
          'User-space ingress proxy is not attached to this API server.',
        );
      }
      const items = ctx.ingressManager.listRoutes().map((r) => ({
        id: r.id,
        ...(r.domainId ? { domainId: r.domainId } : {}),
        applicationId: r.applicationId,
        hostname: r.hostname,
        isWildcard: r.isWildcard,
        kind: r.kind,
        ...(r.targets ? { targets: r.targets } : {}),
        ...(r.staticConfig
          ? {
              staticConfig: {
                rootDir: r.staticConfig.rootDir,
                ...(r.staticConfig.spaFallback !== undefined
                  ? { spaFallback: r.staticConfig.spaFallback }
                  : {}),
              },
            }
          : {}),
      }));
      return { items };
    },
  );

  typed.post(
    '/api/v1/ingress/reload',
    {
      preHandler: [guards.requirePermission('settings:write'), guards.requireCsrf],
      schema: {
        tags: ['ingress'],
        summary: 'Gracefully reload ingress routes and TLS certificates from database state',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            ok: z.literal(true),
            status: IngressStatusSchema,
          }),
        },
      },
    },
    async (request) => {
      if (!ctx.ingressManager) {
        throw new CapabilityError(
          'ingress_proxy',
          'User-space ingress proxy is not attached to this API server.',
        );
      }
      if (ctx.syncIngressRoutes) {
        await ctx.syncIngressRoutes();
      } else if (ctx.domainManager) {
        await ctx.domainManager.syncRoutes(ctx.ingressManager.getStatus().httpBound);
      }
      if (ctx.certificateManager) {
        const bundles = ctx.certificateManager.loadActiveTlsBundles();
        ctx.ingressManager.reloadCertificates(bundles);
      }

      const status = ctx.ingressManager.getStatus();
      recordAudit(ctx, request, {
        action: 'ingress.reloaded',
        resourceType: 'ingress',
        summary: `Reloaded ingress (${status.routeCount} route(s), ${status.certificateCount} certificate(s)).`,
      });
      return { ok: true as const, status };
    },
  );

  typed.get(
    '/api/v1/ingress/external-proxies',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['ingress'],
        summary: 'Inspect host reverse proxies (Caddy, Nginx, Traefik) and write permissions',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: ExternalProxyReportSchema,
        },
      },
    },
    async () => {
      return detectExternalProxies({
        extraConfigPaths: ctx.config.ingress.externalProxyConfigPaths,
      });
    },
  );

  typed.get(
    '/api/v1/ingress/external-proxies/config',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['ingress'],
        summary: 'Render an upstream reverse proxy config snippet forwarding to user-space ingress',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          provider: z.enum(['caddy', 'nginx', 'traefik']),
          hostname: z.string().min(1).max(255),
          enableHttps: z.coerce.boolean().default(true),
          tlsEmail: z.string().email().max(254).optional(),
        }),
        response: {
          200: z.object({
            provider: z.enum(['caddy', 'nginx', 'traefik']),
            hostname: z.string(),
            upstream: z.string(),
            config: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const upstreamHost = ctx.config.ingress.host;
      const upstreamPort = ctx.config.ingress.port;
      const config = renderExternalProxyConfig(request.query.provider, {
        hostname: request.query.hostname,
        upstreamHost,
        upstreamPort,
        enableHttps: request.query.enableHttps,
        maxBodySizeBytes: ctx.config.ingress.maxBodySizeBytes,
        ...(request.query.tlsEmail ? { tlsEmail: request.query.tlsEmail } : {}),
      });
      return {
        provider: request.query.provider,
        hostname: request.query.hostname.trim().toLowerCase(),
        upstream: `http://${upstreamHost}:${upstreamPort}`,
        config,
      };
    },
  );

  typed.get(
    '/api/v1/ingress/tls-capabilities',
    {
      preHandler: [guards.requirePermission('settings:read')],
      schema: {
        tags: ['ingress'],
        summary: 'Inspect honest TLS and ACME challenge capabilities for this host',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: TlsCapabilityReportSchema,
        },
      },
    },
    async () => {
      if (ctx.certificateManager) {
        return ctx.certificateManager.getTlsCapabilities();
      }
      const tlsBound = ctx.ingressManager?.getStatus().tlsBound ?? false;
      const upstreamTls = ctx.config.ingress.upstreamTlsTerminated;
      return {
        checkedAt: ctx.now().toISOString(),
        httpsListenerBound: tlsBound,
        upstreamTlsTerminated: upstreamTls,
        httpsEnabled: tlsBound || upstreamTls,
        acmeDirectoryUrl: 'https://acme-v02.api.letsencrypt.org/directory',
        challenges: [
          {
            challenge: 'dns-01' as const,
            status: 'AVAILABLE_WITH_CONFIGURATION' as const,
            details: 'Certificate manager is not attached to this server instance.',
          },
          {
            challenge: 'upstream_tls' as const,
            status: upstreamTls
              ? ('AVAILABLE' as const)
              : ('AVAILABLE_WITH_CONFIGURATION' as const),
            details: upstreamTls
              ? 'Upstream reverse proxy TLS termination is configured.'
              : 'Configure an upstream reverse proxy for TLS termination.',
          },
          {
            challenge: 'http-01' as const,
            status: 'BLOCKED_BY_ADMIN_PERMISSIONS' as const,
            details: 'Requires public TCP port 80, unavailable without privileges.',
          },
          {
            challenge: 'tls-alpn-01' as const,
            status: 'BLOCKED_BY_ADMIN_PERMISSIONS' as const,
            details: 'Requires public TCP port 443, unavailable without privileges.',
          },
        ],
      };
    },
  );
}
