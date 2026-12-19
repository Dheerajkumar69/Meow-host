import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import websocket from '@fastify/websocket';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { RateLimitError } from '@meowdeploy/shared';
import {
  SERVER_VERSION,
  type CreateServerOptions,
  type ServerContext,
} from './context.js';
import { createAuthGuards } from './plugins/auth.js';
import { createDashboardNotFoundHandler, isDashboardStaticPath } from './plugins/dashboard.js';
import { registerRequestContextAndErrors } from './plugins/error-handler.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAppRoutes } from './routes/apps.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerDeploymentRoutes } from './routes/deployments.js';
import { registerDomainRoutes } from './routes/domains.js';
import { registerGitRoutes } from './routes/git.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerIngressRoutes } from './routes/ingress.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerMonitoringRoutes } from './routes/monitoring.js';
import { registerProcessRoutes } from './routes/processes.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerRuntimeRoutes } from './routes/runtimes.js';
import { registerServiceRoutes } from './routes/services.js';
import { registerStorageRoutes } from './routes/storage.js';
import { registerUpdateRoutes } from './routes/updates.js';
import { registerUserRoutes } from './routes/users.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { registerWebSocketRoutes } from './routes/ws.js';

export interface ServerInstance {
  app: FastifyInstance;
  ctx: ServerContext;
  close(): Promise<void>;
}

export async function createServer(options: CreateServerOptions): Promise<ServerInstance> {
  const ctx: ServerContext = {
    config: options.config,
    dbContext: options.dbContext,
    keyManager: options.keyManager,
    logger: options.logger.child('server'),
    eventBus: options.eventBus,
    setupToken: options.setupToken,
    setupTokenFilePath: options.setupTokenFilePath,
    exposeOpenApi: options.exposeOpenApi ?? false,
    deploymentExecutor: options.deploymentExecutor,
    supervisor: options.supervisor,
    runtimeManager: options.runtimeManager,
    buildCache: options.buildCache,
    ingressManager: options.ingressManager,
    domainManager: options.domainManager,
    certificateManager: options.certificateManager,
    syncIngressRoutes: options.syncIngressRoutes,
    gitAutomation: options.gitAutomation,
    scheduler: options.scheduler,
    metricsCollector: options.metricsCollector,
    notifications: options.notifications,
    serviceManager: options.serviceManager,
    backupService: options.backupService,
    updateManager: options.updateManager,
    dashboardDistDir: options.dashboardDistDir,
    gitFetchImpl: options.gitFetchImpl,
    gitDnsResolver: options.gitDnsResolver,
    now: options.now ?? (() => new Date()),
    authLockout: {
      maxAttempts: options.authLockout?.maxAttempts ?? 5,
      lockoutMinutes: options.authLockout?.lockoutMinutes ?? 15,
    },
    wsSessionCheckIntervalMs: options.wsSessionCheckIntervalMs ?? 30_000,
    wsMaxConnectionsPerUser: options.wsMaxConnectionsPerUser ?? 10,
  };

  const app = Fastify({
    logger: false,
    trustProxy: ctx.config.server.trustProxy,
    bodyLimit: ctx.config.server.maxBodySizeBytes,
    routerOptions: {
      ignoreTrailingSlash: false,
      maxParamLength: 256,
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const dashboardNotFound = createDashboardNotFoundHandler(ctx);
  registerRequestContextAndErrors(app, ctx, dashboardNotFound);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    hsts: ctx.config.server.cookieSecure === 'always',
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });

  const allowedOriginsSet = new Set(
    ctx.config.server.corsOrigins.map((origin) => {
      try {
        return new URL(origin).origin.toLowerCase();
      } catch {
        return origin.trim().toLowerCase();
      }
    }),
  );

  await app.register(cors, {
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-CSRF-Token',
      'X-Request-Id',
      'Idempotency-Key',
    ],
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      try {
        const normalized = new URL(origin).origin.toLowerCase();
        callback(null, allowedOriginsSet.has(normalized));
      } catch {
        callback(null, false);
      }
    },
  });

  await app.register(cookie);

  await app.register(rateLimit, {
    max: ctx.config.server.rateLimitMax,
    timeWindow: '1 minute',
    allowList: (request) => isDashboardStaticPath(request.url),
    errorResponseBuilder: () =>
      new RateLimitError('Too many requests. Please slow down and try again.'),
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: `${ctx.config.platformName} API`,
        description: 'No-sudo, no-Docker self-hosted application deployment platform API.',
        version: SERVER_VERSION,
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'Opaque API token created via POST /api/v1/auth/tokens',
          },
          cookieAuth: {
            type: 'apiKey',
            in: 'cookie',
            name: 'md_session',
            description: 'HttpOnly session cookie set by login/setup',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(websocket, {
    options: {
      maxPayload: 16 * 1024,
    },
  });

  const guards = createAuthGuards(ctx);

  registerHealthRoutes(app, ctx, guards);
  registerAuthRoutes(app, ctx, guards);
  registerUserRoutes(app, ctx, guards);
  registerProjectRoutes(app, ctx, guards);
  registerAppRoutes(app, ctx, guards);
  registerDeploymentRoutes(app, ctx, guards);
  registerProcessRoutes(app, ctx, guards);
  registerRuntimeRoutes(app, ctx, guards);
  registerDomainRoutes(app, ctx, guards);
  registerIngressRoutes(app, ctx, guards);
  registerGitRoutes(app, ctx, guards);
  registerJobRoutes(app, ctx, guards);
  registerStorageRoutes(app, ctx, guards);
  registerMonitoringRoutes(app, ctx, guards);
  registerServiceRoutes(app, ctx, guards);
  registerBackupRoutes(app, ctx, guards);
  registerUpdateRoutes(app, ctx, guards);
  registerWebhookRoutes(app, ctx);
  registerAdminRoutes(app, ctx, guards);

  const wsController = registerWebSocketRoutes(app, ctx);

  app.get(
    '/api/v1/openapi.json',
    {
      schema: { hide: true },
      ...(ctx.exposeOpenApi ? {} : { preHandler: [guards.requireAuth] }),
    },
    async () => app.swagger(),
  );

  await app.ready();

  let closed = false;
  return {
    app,
    ctx,
    async close() {
      if (closed) return;
      closed = true;
      wsController.closeAll();
      await app.close();
    },
  };
}
