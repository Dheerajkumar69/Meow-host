import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import {
  AuthenticationError,
  AuthorizationError,
  hasPermission,
  RateLimitError,
  redactString,
  redactValue,
  type Permission,
  type PlatformEventMap,
  type PlatformEventName,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { resolveAuthFromRequest } from '../plugins/auth.js';
import { extractOriginHeader, isAllowedOrigin } from '../security/csrf.js';

const MAX_WS_MESSAGE_BYTES = 16 * 1024;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;

const WS_CHANNELS = [
  'deployment.state_changed',
  'deployment.log',
  'process.state_changed',
  'process.health_changed',
  'audit.recorded',
  'ingress.reloaded',
  'domain.status_changed',
  'certificate.status_changed',
  'certificate.expiring',
  'webhook.received',
  'preview.updated',
  'job.execution_changed',
  'metrics.updated',
  'service.status_changed',
  'alert.triggered',
  'backup.status_changed',
] as const;

const CHANNEL_PERMISSIONS: Readonly<Record<PlatformEventName, readonly Permission[]>> = {
  'deployment.state_changed': ['deployments:read'],
  'deployment.log': ['deployments:read', 'logs:read'],
  'process.state_changed': ['apps:read'],
  'process.health_changed': ['apps:read'],
  'audit.recorded': ['audit:read'],
  'ingress.reloaded': ['settings:read'],
  'domain.status_changed': ['domains:read'],
  'certificate.status_changed': ['domains:read'],
  'certificate.expiring': ['domains:read'],
  'webhook.received': ['apps:read'],
  'preview.updated': ['deployments:read'],
  'job.execution_changed': ['jobs:read'],
  'metrics.updated': ['apps:read'],
  'service.status_changed': ['apps:read'],
  'alert.triggered': ['settings:read'],
  'backup.status_changed': ['backups:read'],
};

const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    channel: z.enum(WS_CHANNELS),
    filter: z
      .object({
        deploymentId: z.string().min(1).max(128).optional(),
        appId: z.string().min(1).max(128).optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    channel: z.enum(WS_CHANNELS),
  }),
  z.object({
    type: z.literal('ping'),
  }),
]);

interface SubscriptionFilter {
  deploymentId?: string;
  appId?: string;
}

interface ActiveConnection {
  socket: WebSocket;
  userId: string;
  sessionId: string;
  subscriptions: Map<PlatformEventName, SubscriptionFilter>;
}

function safeSend(conn: ActiveConnection, payload: Record<string, unknown>): boolean {
  if (conn.socket.readyState !== 1 /* OPEN */) return false;
  if (conn.socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
    conn.socket.close(1013, 'Backpressure limit exceeded');
    return false;
  }
  try {
    conn.socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function matchesFilter(
  payload: Record<string, unknown>,
  filter: SubscriptionFilter,
): boolean {
  if (filter.deploymentId && payload.deploymentId !== filter.deploymentId) {
    return false;
  }
  if (filter.appId && payload.appId !== filter.appId) {
    return false;
  }
  return true;
}

function sanitizeEventPayload(
  channel: PlatformEventName,
  payload: PlatformEventMap[PlatformEventName],
): Record<string, unknown> {
  const redacted = redactValue(payload) as Record<string, unknown>;
  if (channel === 'deployment.log' && typeof redacted.line === 'string') {
    redacted.line = redactString(redacted.line);
  }
  return redacted;
}

export function registerWebSocketRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): { closeAll: () => void } {
  const connections = new Set<ActiveConnection>();
  const userConnectionCounts = new Map<string, number>();
  const unsubscribers: Array<() => void> = [];

  for (const channel of WS_CHANNELS) {
    const unsubscribe = ctx.eventBus.on(channel, (payload) => {
      if (connections.size === 0) return;
      const sanitized = sanitizeEventPayload(channel, payload);

      for (const conn of connections) {
        const filter = conn.subscriptions.get(channel);
        if (!filter) continue;
        if (!matchesFilter(sanitized, filter)) continue;

        // Re-check live session/role before delivering sensitive events.
        const freshUser = ctx.dbContext.repos.users.findById(conn.userId);
        const freshSession = ctx.dbContext.repos.sessions.findById(conn.sessionId);
        if (
          !freshUser ||
          freshUser.disabledAt !== null ||
          !freshSession ||
          freshSession.revokedAt !== null ||
          Date.parse(freshSession.expiresAt) <= ctx.now().getTime()
        ) {
          conn.socket.close(4401, 'Session expired or revoked');
          continue;
        }

        const required = CHANNEL_PERMISSIONS[channel];
        if (!required.every((perm) => hasPermission(freshUser.role, perm))) {
          conn.subscriptions.delete(channel);
          continue;
        }

        safeSend(conn, {
          type: 'event',
          channel,
          payload: sanitized,
          timestamp: ctx.now().toISOString(),
        });
      }
    });
    unsubscribers.push(unsubscribe);
  }

  const sessionSweepTimer = setInterval(() => {
    const nowMs = ctx.now().getTime();
    for (const conn of connections) {
      const session = ctx.dbContext.repos.sessions.findById(conn.sessionId);
      const user = ctx.dbContext.repos.users.findById(conn.userId);
      if (
        !session ||
        session.revokedAt !== null ||
        Date.parse(session.expiresAt) <= nowMs ||
        !user ||
        user.disabledAt !== null
      ) {
        conn.socket.close(4401, 'Session expired or revoked');
      }
    }
  }, ctx.wsSessionCheckIntervalMs);
  sessionSweepTimer.unref();

  app.get(
    '/api/v1/ws',
    {
      websocket: true,
      schema: { hide: true },
      preValidation: async (request) => {
        const auth = resolveAuthFromRequest(request, ctx);
        if (!auth) {
          throw new AuthenticationError('Authentication is required to open a WebSocket stream.');
        }

        // CSWSH protection for cookie-authenticated upgrades.
        if (auth.authMethod === 'cookie') {
          const origin = extractOriginHeader(request);
          if (!isAllowedOrigin(origin, ctx.config.server.corsOrigins, request.headers.host)) {
            throw new AuthorizationError('WebSocket origin is not permitted.');
          }
        }

        const currentCount = userConnectionCounts.get(auth.user.id) ?? 0;
        if (currentCount >= ctx.wsMaxConnectionsPerUser) {
          throw new RateLimitError('Maximum concurrent WebSocket connections exceeded.');
        }

        request.auth = auth;
      },
    },
    (socket, request) => {
      const auth = request.auth!;
      const conn: ActiveConnection = {
        socket,
        userId: auth.user.id,
        sessionId: auth.session.id,
        subscriptions: new Map(),
      };

      connections.add(conn);
      userConnectionCounts.set(auth.user.id, (userConnectionCounts.get(auth.user.id) ?? 0) + 1);

      safeSend(conn, {
        type: 'ready',
        userId: auth.user.id,
        channels: WS_CHANNELS.filter((channel) =>
          CHANNEL_PERMISSIONS[channel].every((perm) => hasPermission(auth.user.role, perm)),
        ),
        timestamp: ctx.now().toISOString(),
      });

      const cleanup = () => {
        if (!connections.delete(conn)) return;
        const nextCount = (userConnectionCounts.get(conn.userId) ?? 1) - 1;
        if (nextCount <= 0) {
          userConnectionCounts.delete(conn.userId);
        } else {
          userConnectionCounts.set(conn.userId, nextCount);
        }
        conn.subscriptions.clear();
      };

      socket.on('close', cleanup);
      socket.on('error', cleanup);

      socket.on('message', (rawData: Buffer | ArrayBuffer | Buffer[]) => {
        const byteLength = Array.isArray(rawData)
          ? rawData.reduce((sum, buf) => sum + buf.byteLength, 0)
          : rawData.byteLength;
        if (byteLength > MAX_WS_MESSAGE_BYTES) {
          safeSend(conn, {
            type: 'error',
            code: 'VALIDATION_ERROR',
            message: 'Message exceeds maximum allowed size.',
          });
          return;
        }

        let parsedJson: unknown;
        try {
          const text = Array.isArray(rawData)
            ? Buffer.concat(rawData).toString('utf8')
            : Buffer.from(rawData as ArrayBuffer).toString('utf8');
          parsedJson = JSON.parse(text);
        } catch {
          safeSend(conn, {
            type: 'error',
            code: 'VALIDATION_ERROR',
            message: 'WebSocket frame must be valid JSON.',
          });
          return;
        }

        const parsed = ClientMessageSchema.safeParse(parsedJson);
        if (!parsed.success) {
          safeSend(conn, {
            type: 'error',
            code: 'VALIDATION_ERROR',
            message: 'Invalid WebSocket control message.',
          });
          return;
        }

        const msg = parsed.data;
        if (msg.type === 'ping') {
          safeSend(conn, { type: 'pong', timestamp: ctx.now().toISOString() });
          return;
        }

        if (msg.type === 'unsubscribe') {
          conn.subscriptions.delete(msg.channel);
          safeSend(conn, { type: 'unsubscribed', channel: msg.channel });
          return;
        }

        const freshUser = ctx.dbContext.repos.users.findById(conn.userId);
        if (!freshUser || freshUser.disabledAt !== null) {
          socket.close(4401, 'Session expired or revoked');
          return;
        }

        const required = CHANNEL_PERMISSIONS[msg.channel];
        if (!required.every((perm) => hasPermission(freshUser.role, perm))) {
          safeSend(conn, {
            type: 'error',
            code: 'AUTHORIZATION_DENIED',
            message: `Insufficient permissions to subscribe to '${msg.channel}'.`,
          });
          return;
        }

        const filter: SubscriptionFilter = {
          ...(msg.filter?.deploymentId ? { deploymentId: msg.filter.deploymentId } : {}),
          ...(msg.filter?.appId ? { appId: msg.filter.appId } : {}),
        };
        conn.subscriptions.set(msg.channel, filter);
        safeSend(conn, {
          type: 'subscribed',
          channel: msg.channel,
          ...(Object.keys(filter).length > 0 ? { filter } : {}),
        });
      });
    },
  );

  return {
    closeAll() {
      clearInterval(sessionSweepTimer);
      for (const unsub of unsubscribers) unsub();
      for (const conn of connections) {
        try {
          conn.socket.close(1001, 'Server shutting down');
        } catch {
          // Ignore errors during shutdown.
        }
      }
      connections.clear();
      userConnectionCounts.clear();
    },
  };
}
