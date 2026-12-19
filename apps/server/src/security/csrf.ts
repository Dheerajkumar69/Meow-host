import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  constantTimeEqual,
  signHmacSha256,
  type KeyManager,
} from '@meowdeploy/security';
import type { PlatformConfig } from '@meowdeploy/shared';

export const PLAIN_SESSION_COOKIE = 'md_session';
export const SECURE_SESSION_COOKIE = '__Host-md_session';
export const CSRF_COOKIE_NAME = 'md_csrf';

export function deriveCsrfToken(sessionId: string, keyManager: KeyManager): string {
  const activeKey = keyManager.getActiveKey();
  return signHmacSha256(activeKey.key.toString('base64'), `csrf:${sessionId}`);
}

export function verifyCsrfToken(
  sessionId: string,
  providedToken: string | undefined,
  keyManager: KeyManager,
): boolean {
  if (!providedToken || providedToken.trim() === '') return false;
  const cleaned = providedToken.trim();

  // Verify against any key in the keyring so active sessions survive key rotation.
  for (const keyId of keyManager.listKeyIds()) {
    const keyRecord = keyManager.getKeyById(keyId);
    if (!keyRecord) continue;
    const expected = signHmacSha256(keyRecord.key.toString('base64'), `csrf:${sessionId}`);
    if (constantTimeEqual(expected, cleaned)) {
      return true;
    }
  }
  return false;
}

export function resolveCookieSecure(request: FastifyRequest, config: PlatformConfig): boolean {
  if (config.server.cookieSecure === 'always') return true;
  if (config.server.cookieSecure === 'never') return false;

  if (config.server.trustProxy) {
    const forwardedProto = request.headers['x-forwarded-proto'];
    if (typeof forwardedProto === 'string') {
      const firstProto = forwardedProto.split(',')[0]?.trim().toLowerCase();
      if (firstProto === 'https') return true;
    }
  }

  return request.protocol === 'https';
}

export function getSessionCookieName(secure: boolean): string {
  return secure ? SECURE_SESSION_COOKIE : PLAIN_SESSION_COOKIE;
}

export function readSessionCookie(request: FastifyRequest): string | undefined {
  const secureValue = request.cookies[SECURE_SESSION_COOKIE];
  if (typeof secureValue === 'string' && secureValue.length > 0) {
    return secureValue;
  }
  const plainValue = request.cookies[PLAIN_SESSION_COOKIE];
  if (typeof plainValue === 'string' && plainValue.length > 0) {
    return plainValue;
  }
  return undefined;
}

export function setAuthCookies(
  reply: FastifyReply,
  request: FastifyRequest,
  config: PlatformConfig,
  params: {
    sessionToken: string;
    csrfToken: string;
    expiresAt: Date;
  },
): void {
  const secure = resolveCookieSecure(request, config);
  const sessionCookieName = getSessionCookieName(secure);

  reply.setCookie(sessionCookieName, params.sessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    expires: params.expiresAt,
  });

  reply.setCookie(CSRF_COOKIE_NAME, params.csrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    secure,
    path: '/',
    expires: params.expiresAt,
  });
}

export function clearAuthCookies(
  reply: FastifyReply,
  request: FastifyRequest,
  config: PlatformConfig,
): void {
  const secure = resolveCookieSecure(request, config);

  reply.clearCookie(PLAIN_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    path: '/',
  });
  reply.clearCookie(SECURE_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: true,
    path: '/',
  });
  reply.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    sameSite: 'lax',
    secure,
    path: '/',
  });
}

export function extractOriginHeader(request: FastifyRequest): string | null {
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin.trim() !== '') {
    return origin.trim();
  }
  const referer = request.headers.referer;
  if (typeof referer === 'string' && referer.trim() !== '') {
    try {
      return new URL(referer).origin;
    } catch {
      return 'invalid';
    }
  }
  return null;
}

export function isAllowedOrigin(
  origin: string | null,
  allowedOrigins: readonly string[],
  requestHost: string | undefined,
): boolean {
  // Requests without Origin/Referer (e.g., curl / same-origin non-CORS CLI) are allowed at the origin layer;
  // cookie-based mutations still require the HMAC X-CSRF-Token header.
  if (origin === null) return true;
  if (origin === 'null' || origin === 'invalid') return false;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  const normalizedOrigin = parsedOrigin.origin.toLowerCase();

  for (const allowed of allowedOrigins) {
    try {
      if (new URL(allowed).origin.toLowerCase() === normalizedOrigin) {
        return true;
      }
    } catch {
      if (allowed.trim().toLowerCase() === normalizedOrigin) {
        return true;
      }
    }
  }

  if (requestHost && parsedOrigin.host.toLowerCase() === requestHost.trim().toLowerCase()) {
    return true;
  }

  return false;
}
