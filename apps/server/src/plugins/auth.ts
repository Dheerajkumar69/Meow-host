import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { hashToken } from '@meowdeploy/security';
import {
  assertPermission,
  AuthenticationError,
  AuthorizationError,
  type Permission,
} from '@meowdeploy/shared';
import type { AuthContext, ServerContext } from '../context.js';
import {
  extractOriginHeader,
  isAllowedOrigin,
  readSessionCookie,
  verifyCsrfToken,
} from '../security/csrf.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

export function resolveAuthFromRequest(
  request: FastifyRequest,
  ctx: ServerContext,
): AuthContext | null {
  let rawToken: string | undefined;
  let authMethod: 'cookie' | 'bearer' | null = null;

  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      return null;
    }
    rawToken = match[1];
    authMethod = 'bearer';
  } else {
    const cookieToken = readSessionCookie(request);
    if (cookieToken) {
      rawToken = cookieToken;
      authMethod = 'cookie';
    }
  }

  if (!rawToken || !authMethod) return null;

  const tokenHash = hashToken(rawToken);
  const nowDate = ctx.now();
  const nowIso = nowDate.toISOString();
  const session = ctx.dbContext.repos.sessions.findActiveByTokenHash(tokenHash, nowIso);
  if (!session) return null;

  const user = ctx.dbContext.repos.users.findById(session.userId);
  if (!user || user.disabledAt !== null) return null;

  const lastUsedMs = session.lastUsedAt ? Date.parse(session.lastUsedAt) : 0;
  if (!session.lastUsedAt || nowDate.getTime() - lastUsedMs >= LAST_USED_TOUCH_INTERVAL_MS) {
    ctx.dbContext.repos.sessions.touch(session.id, nowIso);
  }

  return { user, session, authMethod };
}

export function createAuthGuards(ctx: ServerContext) {
  const requireAuth: preHandlerHookHandler = async (request) => {
    const auth = request.auth ?? resolveAuthFromRequest(request, ctx);
    if (!auth) {
      throw new AuthenticationError('Authentication is required.');
    }
    request.auth = auth;
  };

  const requireOrigin: preHandlerHookHandler = async (request) => {
    const origin = extractOriginHeader(request);
    if (!isAllowedOrigin(origin, ctx.config.server.corsOrigins, request.headers.host)) {
      throw new AuthorizationError('Request origin is not permitted.');
    }
  };

  const requireCsrf: preHandlerHookHandler = async (request) => {
    if (!MUTATING_METHODS.has(request.method)) return;

    const origin = extractOriginHeader(request);
    if (!isAllowedOrigin(origin, ctx.config.server.corsOrigins, request.headers.host)) {
      throw new AuthorizationError('Request origin is not permitted.');
    }

    // Bearer token requests are not auto-attached by browsers and bypass CSRF token check.
    if (request.auth?.authMethod === 'bearer') return;

    if (!request.auth) {
      throw new AuthenticationError('Authentication is required.');
    }

    const headerToken = request.headers['x-csrf-token'];
    const tokenValue = typeof headerToken === 'string' ? headerToken : undefined;
    if (!verifyCsrfToken(request.auth.session.id, tokenValue, ctx.keyManager)) {
      throw new AuthorizationError('Invalid or missing CSRF token.');
    }
  };

  const requirePermission = (permission: Permission): preHandlerHookHandler => {
    return async (request) => {
      if (!request.auth) {
        const resolved = resolveAuthFromRequest(request, ctx);
        if (!resolved) {
          throw new AuthenticationError('Authentication is required.');
        }
        request.auth = resolved;
      }
      assertPermission(request.auth.user.role, permission);
    };
  };

  return {
    requireAuth,
    requireOrigin,
    requireCsrf,
    requirePermission,
  };
}

export function recordAudit(
  ctx: ServerContext,
  request: FastifyRequest,
  input: {
    action: string;
    resourceType: string;
    resourceId?: string | null;
    summary: string;
    metadata?: Record<string, unknown>;
    actorId?: string | null;
    actorRole?: string | null;
    extraSecrets?: readonly string[];
  },
): void {
  const actorId = input.actorId !== undefined ? input.actorId : (request.auth?.user.id ?? null);
  const actorRole =
    input.actorRole !== undefined ? input.actorRole : (request.auth?.user.role ?? null);

  const entry = ctx.dbContext.repos.auditLogs.record({
    actorId,
    actorRole,
    action: input.action,
    resourceType: input.resourceType,
    ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
    summary: input.summary,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    ipAddress: request.ip,
    ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
  });

  ctx.eventBus.emit('audit.recorded', {
    action: entry.action,
    actorId: entry.actorId,
    resourceType: entry.resourceType,
    ...(entry.resourceId ? { resourceId: entry.resourceId } : {}),
    timestamp: entry.createdAt,
  });
}
