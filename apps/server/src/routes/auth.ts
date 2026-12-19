import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction, type PublicUser } from '@meowdeploy/database';
import {
  buildOtpauthUri,
  constantTimeEqual,
  decryptSecret,
  encryptSecret,
  generateOpaqueToken,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  hashToken,
  needsPasswordRehash,
  verifyPassword,
  verifyTotpCode,
} from '@meowdeploy/security';
import {
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  PlatformError,
  RateLimitError,
  ROLE_PERMISSIONS,
  ValidationError,
} from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';
import { recordAudit, type createAuthGuards } from '../plugins/auth.js';
import {
  clearAuthCookies,
  deriveCsrfToken,
  setAuthCookies,
} from '../security/csrf.js';
import { isLoopbackAddress, removeSetupTokenFile } from '../security/setup-token.js';

export const PublicUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  role: z.enum(['owner', 'admin', 'developer', 'read_only']),
  totpEnabled: z.boolean(),
  failedLoginAttempts: z.number(),
  lockedUntil: z.string().nullable(),
  disabledAt: z.string().nullable(),
  lastLoginAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const SessionSchema = z.object({
  id: z.string(),
  userId: z.string(),
  label: z.string().nullable(),
  kind: z.enum(['session', 'api_token']),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});

const EmailSchema = z.string().trim().toLowerCase().email().max(254);

function buildTotpAad(userId: string): string {
  return `totp:${userId}`;
}

function consumeRecoveryCode(
  storedJson: string | null,
  providedCode: string,
): { matched: boolean; nextJson: string | null } {
  if (!storedJson) return { matched: false, nextJson: storedJson };
  let hashes: string[];
  try {
    hashes = JSON.parse(storedJson) as string[];
    if (!Array.isArray(hashes)) return { matched: false, nextJson: storedJson };
  } catch {
    return { matched: false, nextJson: storedJson };
  }

  const targetHash = hashRecoveryCode(providedCode);
  let matchedIndex = -1;
  for (let i = 0; i < hashes.length; i += 1) {
    const candidate = hashes[i];
    if (typeof candidate === 'string' && constantTimeEqual(candidate, targetHash)) {
      matchedIndex = i;
      break;
    }
  }

  if (matchedIndex === -1) return { matched: false, nextJson: storedJson };
  const remaining = [...hashes.slice(0, matchedIndex), ...hashes.slice(matchedIndex + 1)];
  return { matched: true, nextJson: JSON.stringify(remaining) };
}

function serializeUser(user: PublicUser): PublicUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    totpEnabled: user.totpEnabled,
    failedLoginAttempts: user.failedLoginAttempts,
    lockedUntil: user.lockedUntil,
    disabledAt: user.disabledAt,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

let cachedDummyHash: Promise<string> | null = null;
function getDummyPasswordHash(): Promise<string> {
  if (!cachedDummyHash) {
    cachedDummyHash = hashPassword('dummy-timing-equalization-password!');
  }
  return cachedDummyHash;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  guards: ReturnType<typeof createAuthGuards>,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authRateLimit = {
    max: ctx.config.server.authRateLimitMax,
    timeWindow: '1 minute',
  };

  typed.get(
    '/api/v1/auth/setup-status',
    {
      schema: {
        tags: ['auth'],
        summary: 'Check whether the platform owner account has been initialized',
        response: {
          200: z.object({
            initialized: z.boolean(),
            setupTokenRequired: z.boolean(),
            platformName: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const initialized = ctx.dbContext.repos.users.count() > 0;
      const setupTokenRequired =
        !initialized &&
        (ctx.setupToken !== undefined || !isLoopbackAddress(request.ip));
      return {
        initialized,
        setupTokenRequired,
        platformName: ctx.config.platformName,
      };
    },
  );

  typed.post(
    '/api/v1/auth/setup',
    {
      preHandler: [guards.requireOrigin],
      config: { rateLimit: authRateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Create the initial owner account (first-run only)',
        body: z.object({
          email: EmailSchema,
          displayName: z.string().trim().min(1).max(100),
          password: z.string().min(10).max(1024),
          setupToken: z.string().min(1).max(256).optional(),
        }),
        response: {
          201: z.object({
            user: PublicUserSchema,
            csrfToken: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { email, displayName, password, setupToken } = request.body;

      // Enforce setup token if explicitly configured OR if accessed from non-loopback.
      if (ctx.setupToken !== undefined) {
        if (!setupToken || !constantTimeEqual(setupToken.trim(), ctx.setupToken)) {
          throw new AuthorizationError('A valid setup token is required to initialize the platform.');
        }
      } else if (!isLoopbackAddress(request.ip)) {
        throw new AuthorizationError(
          'Initial setup from a non-loopback address requires a configured setup token.',
        );
      }

      const passwordHash = await hashPassword(password);
      const now = ctx.now();
      const expiresAt = new Date(now.getTime() + ctx.config.server.sessionTtlHours * 3_600_000);
      const rawSessionToken = generateOpaqueToken(32);

      const { user, session } = withTransaction(ctx.dbContext.db, () => {
        if (ctx.dbContext.repos.users.count() > 0) {
          throw new ConflictError('Platform owner setup has already been completed.');
        }

        const createdUser = ctx.dbContext.repos.users.create({
          email,
          displayName,
          passwordHash,
          role: 'owner',
        });

        const createdSession = ctx.dbContext.repos.sessions.create({
          userId: createdUser.id,
          tokenHash: hashToken(rawSessionToken),
          kind: 'session',
          label: 'Initial owner session',
          ipAddress: request.ip,
          userAgent: typeof request.headers['user-agent'] === 'string'
            ? request.headers['user-agent'].slice(0, 256)
            : null,
          expiresAt: expiresAt.toISOString(),
        });

        return { user: createdUser, session: createdSession };
      });

      removeSetupTokenFile(ctx.setupTokenFilePath);
      ctx.setupToken = undefined;
      ctx.setupTokenFilePath = undefined;

      const csrfToken = deriveCsrfToken(session.id, ctx.keyManager);
      setAuthCookies(reply, request, ctx.config, {
        sessionToken: rawSessionToken,
        csrfToken,
        expiresAt,
      });

      recordAudit(ctx, request, {
        actorId: user.id,
        actorRole: user.role,
        action: 'auth.owner_setup',
        resourceType: 'user',
        resourceId: user.id,
        summary: `Initialized platform owner account '${user.email}'.`,
      });

      return reply.status(201).send({ user: serializeUser(user), csrfToken });
    },
  );

  typed.post(
    '/api/v1/auth/login',
    {
      preHandler: [guards.requireOrigin],
      config: { rateLimit: authRateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Authenticate with email and password (and TOTP/recovery code if enabled)',
        body: z.object({
          email: EmailSchema,
          password: z.string().min(1).max(1024),
          totpCode: z.string().trim().min(6).max(12).optional(),
          recoveryCode: z.string().trim().min(6).max(32).optional(),
        }),
        response: {
          200: z.object({
            user: PublicUserSchema,
            csrfToken: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { email, password, totpCode, recoveryCode } = request.body;
      const now = ctx.now();
      const user = ctx.dbContext.repos.users.findAuthByEmail(email);

      if (!user) {
        // Timing-safe dummy verification to reduce email enumeration signal.
        await verifyPassword(password, await getDummyPasswordHash());
        recordAudit(ctx, request, {
          actorId: null,
          actorRole: null,
          action: 'auth.login_failed',
          resourceType: 'auth',
          summary: 'Failed login attempt for unknown email.',
          metadata: { email },
        });
        throw new AuthenticationError('Invalid email or password.');
      }

      if (user.disabledAt !== null) {
        await verifyPassword(password, await getDummyPasswordHash());
        recordAudit(ctx, request, {
          actorId: user.id,
          actorRole: user.role,
          action: 'auth.login_failed',
          resourceType: 'user',
          resourceId: user.id,
          summary: 'Blocked login attempt for disabled user.',
        });
        throw new AuthenticationError('Invalid email or password.');
      }

      if (user.lockedUntil && Date.parse(user.lockedUntil) > now.getTime()) {
        throw new RateLimitError(
          'Account is temporarily locked due to repeated failed login attempts.',
          { lockedUntil: user.lockedUntil },
        );
      }

      const passwordValid = await verifyPassword(password, user.passwordHash);
      if (!passwordValid) {
        const nextAttempts = user.failedLoginAttempts + 1;
        const shouldLock = nextAttempts >= ctx.authLockout.maxAttempts;
        const lockedUntil = shouldLock
          ? new Date(now.getTime() + ctx.authLockout.lockoutMinutes * 60_000).toISOString()
          : null;
        ctx.dbContext.repos.users.recordFailedLogin(user.id, lockedUntil);

        recordAudit(ctx, request, {
          actorId: user.id,
          actorRole: user.role,
          action: shouldLock ? 'auth.account_locked' : 'auth.login_failed',
          resourceType: 'user',
          resourceId: user.id,
          summary: shouldLock
            ? `Account locked after ${nextAttempts} failed login attempts.`
            : 'Failed login attempt (invalid password).',
          ...(lockedUntil ? { metadata: { lockedUntil } } : {}),
        });
        throw new AuthenticationError('Invalid email or password.');
      }

      if (user.totpEnabled) {
        if (!totpCode && !recoveryCode) {
          throw new PlatformError({
            code: 'AUTHENTICATION_REQUIRED',
            statusCode: 401,
            publicMessage: 'Two-factor authentication code is required.',
            details: { totpRequired: true },
          });
        }

        let secondFactorOk = false;
        let usedRecovery = false;

        if (totpCode && user.totpSecretEnc) {
          const secret = decryptSecret(user.totpSecretEnc, ctx.keyManager, buildTotpAad(user.id));
          const result = verifyTotpCode(secret, totpCode, {
            timestampMs: now.getTime(),
            lastUsedStep: user.totpLastStep,
          });
          if (result.valid && result.matchedStep !== null) {
            // Atomic compare-and-advance prevents concurrent replay of the same TOTP step.
            secondFactorOk = ctx.dbContext.repos.users.claimTotpStep(user.id, result.matchedStep);
          }
        } else if (recoveryCode) {
          const consumed = withTransaction(ctx.dbContext.db, () => {
            const fresh = ctx.dbContext.repos.users.findAuthById(user.id);
            const check = consumeRecoveryCode(fresh?.recoveryCodesJson ?? null, recoveryCode);
            if (check.matched) {
              ctx.dbContext.repos.users.updateRecoveryCodes(user.id, check.nextJson);
            }
            return check.matched;
          });
          if (consumed) {
            secondFactorOk = true;
            usedRecovery = true;
          }
        }

        if (!secondFactorOk) {
          const nextAttempts = user.failedLoginAttempts + 1;
          const shouldLock = nextAttempts >= ctx.authLockout.maxAttempts;
          const lockedUntil = shouldLock
            ? new Date(now.getTime() + ctx.authLockout.lockoutMinutes * 60_000).toISOString()
            : null;
          ctx.dbContext.repos.users.recordFailedLogin(user.id, lockedUntil);

          recordAudit(ctx, request, {
            actorId: user.id,
            actorRole: user.role,
            action: 'auth.totp_failed',
            resourceType: 'user',
            resourceId: user.id,
            summary: 'Failed two-factor authentication attempt during login.',
          });
          throw new AuthenticationError('Invalid two-factor authentication code.');
        }

        if (usedRecovery) {
          recordAudit(ctx, request, {
            actorId: user.id,
            actorRole: user.role,
            action: 'auth.recovery_code_used',
            resourceType: 'user',
            resourceId: user.id,
            summary: 'One-time recovery code consumed during login.',
          });
        }
      }

      if (needsPasswordRehash(user.passwordHash)) {
        const upgradedHash = await hashPassword(password);
        ctx.dbContext.repos.users.updatePassword(user.id, upgradedHash);
      }

      const rawSessionToken = generateOpaqueToken(32);
      const expiresAt = new Date(now.getTime() + ctx.config.server.sessionTtlHours * 3_600_000);

      const session = withTransaction(ctx.dbContext.db, () => {
        ctx.dbContext.repos.users.recordSuccessfulLogin(user.id);
        return ctx.dbContext.repos.sessions.create({
          userId: user.id,
          tokenHash: hashToken(rawSessionToken),
          kind: 'session',
          ipAddress: request.ip,
          userAgent: typeof request.headers['user-agent'] === 'string'
            ? request.headers['user-agent'].slice(0, 256)
            : null,
          expiresAt: expiresAt.toISOString(),
        });
      });

      const csrfToken = deriveCsrfToken(session.id, ctx.keyManager);
      setAuthCookies(reply, request, ctx.config, {
        sessionToken: rawSessionToken,
        csrfToken,
        expiresAt,
      });

      const freshUser = ctx.dbContext.repos.users.findById(user.id)!;
      recordAudit(ctx, request, {
        actorId: freshUser.id,
        actorRole: freshUser.role,
        action: 'auth.login_succeeded',
        resourceType: 'user',
        resourceId: freshUser.id,
        summary: `User '${freshUser.email}' signed in.`,
      });

      return { user: serializeUser(freshUser), csrfToken };
    },
  );

  typed.post(
    '/api/v1/auth/logout',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      schema: {
        tags: ['auth'],
        summary: 'Revoke the current session and clear cookies',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request, reply) => {
      const auth = request.auth!;
      ctx.dbContext.repos.sessions.revokeByIdForUser(auth.session.id, auth.user.id);
      clearAuthCookies(reply, request, ctx.config);
      recordAudit(ctx, request, {
        action: 'auth.logout',
        resourceType: 'session',
        resourceId: auth.session.id,
        summary: 'User signed out.',
      });
      return { ok: true as const };
    },
  );

  typed.post(
    '/api/v1/auth/logout-all',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      schema: {
        tags: ['auth'],
        summary: 'Revoke all active sessions and API tokens for the current user',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ revokedCount: z.number() }),
        },
      },
    },
    async (request, reply) => {
      const auth = request.auth!;
      const revokedCount = ctx.dbContext.repos.sessions.revokeAllForUser(auth.user.id);
      clearAuthCookies(reply, request, ctx.config);
      recordAudit(ctx, request, {
        action: 'auth.logout_all',
        resourceType: 'user',
        resourceId: auth.user.id,
        summary: `Revoked ${revokedCount} session(s) for user.`,
        metadata: { revokedCount },
      });
      return { revokedCount };
    },
  );

  typed.get(
    '/api/v1/auth/me',
    {
      preHandler: [guards.requireAuth],
      schema: {
        tags: ['auth'],
        summary: 'Return current authenticated user, permissions, and CSRF token',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            user: PublicUserSchema,
            permissions: z.array(z.string()),
            sessionId: z.string(),
            authMethod: z.enum(['cookie', 'bearer']),
            csrfToken: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const auth = request.auth!;
      return {
        user: serializeUser(auth.user),
        permissions: [...ROLE_PERMISSIONS[auth.user.role]],
        sessionId: auth.session.id,
        authMethod: auth.authMethod,
        csrfToken: deriveCsrfToken(auth.session.id, ctx.keyManager),
      };
    },
  );

  typed.post(
    '/api/v1/auth/password',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      config: { rateLimit: authRateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Change password for the current user',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          currentPassword: z.string().min(1).max(1024),
          newPassword: z.string().min(10).max(1024),
          revokeOtherSessions: z.boolean().default(true),
        }),
        response: {
          200: z.object({ ok: z.literal(true), revokedOtherSessions: z.number() }),
        },
      },
    },
    async (request) => {
      const auth = request.auth!;
      const user = ctx.dbContext.repos.users.findAuthById(auth.user.id);
      if (!user) throw new AuthenticationError();

      const valid = await verifyPassword(request.body.currentPassword, user.passwordHash);
      if (!valid) {
        recordAudit(ctx, request, {
          action: 'auth.password_change_failed',
          resourceType: 'user',
          resourceId: auth.user.id,
          summary: 'Rejected password change due to invalid current password.',
        });
        throw new AuthenticationError('Current password is incorrect.');
      }

      const nextHash = await hashPassword(request.body.newPassword);
      let revokedOtherSessions = 0;
      withTransaction(ctx.dbContext.db, () => {
        ctx.dbContext.repos.users.updatePassword(auth.user.id, nextHash);
        if (request.body.revokeOtherSessions) {
          revokedOtherSessions = ctx.dbContext.repos.sessions.revokeAllExcept(
            auth.user.id,
            auth.session.id,
          );
        }
      });

      recordAudit(ctx, request, {
        action: 'auth.password_changed',
        resourceType: 'user',
        resourceId: auth.user.id,
        summary: 'User password was updated.',
        metadata: { revokedOtherSessions },
      });

      return { ok: true as const, revokedOtherSessions };
    },
  );

  typed.get(
    '/api/v1/auth/sessions',
    {
      preHandler: [guards.requireAuth],
      schema: {
        tags: ['auth'],
        summary: 'List sessions and API tokens belonging to the current user',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({ items: z.array(SessionSchema) }),
        },
      },
    },
    async (request) => ({
      items: ctx.dbContext.repos.sessions.listForUser(request.auth!.user.id),
    }),
  );

  typed.delete(
    '/api/v1/auth/sessions/:id',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      schema: {
        tags: ['auth'],
        summary: 'Revoke a specific session or API token belonging to the current user',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ id: z.string().min(1).max(128) }),
        response: {
          200: z.object({ ok: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const auth = request.auth!;
      ctx.dbContext.repos.sessions.revokeByIdForUser(request.params.id, auth.user.id);
      recordAudit(ctx, request, {
        action: 'auth.session_revoked',
        resourceType: 'session',
        resourceId: request.params.id,
        summary: 'Revoked user session or API token.',
      });
      return { ok: true as const };
    },
  );

  typed.post(
    '/api/v1/auth/tokens',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      schema: {
        tags: ['auth'],
        summary: 'Create a hashed opaque API token (shown once)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          label: z.string().trim().min(1).max(100),
          expiresInDays: z.number().int().min(1).max(365).default(90),
        }),
        response: {
          201: z.object({
            token: z.string(),
            session: SessionSchema,
          }),
        },
      },
    },
    async (request, reply) => {
      const auth = request.auth!;
      const rawToken = `mdt_${generateOpaqueToken(32)}`;
      const expiresAt = new Date(
        ctx.now().getTime() + request.body.expiresInDays * 24 * 3_600_000,
      );

      const session = ctx.dbContext.repos.sessions.create({
        userId: auth.user.id,
        tokenHash: hashToken(rawToken),
        kind: 'api_token',
        label: request.body.label,
        ipAddress: request.ip,
        expiresAt: expiresAt.toISOString(),
      });

      recordAudit(ctx, request, {
        action: 'auth.api_token_created',
        resourceType: 'session',
        resourceId: session.id,
        summary: `Created API token '${request.body.label}'.`,
        metadata: { expiresAt: session.expiresAt },
        extraSecrets: [rawToken],
      });

      return reply.status(201).send({ token: rawToken, session });
    },
  );

  typed.post(
    '/api/v1/auth/totp/setup',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      config: { rateLimit: authRateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Begin TOTP 2FA enrollment (returns secret and recovery codes once)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          currentPassword: z.string().min(1).max(1024),
        }),
        response: {
          200: z.object({
            secret: z.string(),
            otpauthUri: z.string(),
            recoveryCodes: z.array(z.string()),
          }),
        },
      },
    },
    async (request) => {
      const auth = request.auth!;
      const user = ctx.dbContext.repos.users.findAuthById(auth.user.id);
      if (!user) throw new AuthenticationError();

      const valid = await verifyPassword(request.body.currentPassword, user.passwordHash);
      if (!valid) throw new AuthenticationError('Current password is incorrect.');
      if (user.totpEnabled) {
        throw new ConflictError('Two-factor authentication is already enabled.');
      }

      const secret = generateTotpSecret(20);
      const recoveryCodes = generateRecoveryCodes(10);
      const recoveryHashes = recoveryCodes.map(hashRecoveryCode);
      const secretEnc = encryptSecret(secret, ctx.keyManager, buildTotpAad(user.id));

      ctx.dbContext.repos.users.updateTotp(user.id, {
        totpSecretEnc: secretEnc,
        totpEnabled: false,
        recoveryCodesJson: JSON.stringify(recoveryHashes),
      });

      recordAudit(ctx, request, {
        action: 'auth.totp_setup_started',
        resourceType: 'user',
        resourceId: user.id,
        summary: 'Started TOTP two-factor enrollment.',
        extraSecrets: [secret, ...recoveryCodes],
      });

      return {
        secret,
        otpauthUri: buildOtpauthUri({
          issuer: ctx.config.platformName,
          accountName: user.email,
          secret,
        }),
        recoveryCodes,
      };
    },
  );

  typed.post(
    '/api/v1/auth/totp/verify',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      config: { rateLimit: authRateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Confirm TOTP 2FA enrollment with a live code',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          code: z.string().trim().min(6).max(12),
        }),
        response: {
          200: z.object({ totpEnabled: z.literal(true) }),
        },
      },
    },
    async (request) => {
      const auth = request.auth!;
      const user = ctx.dbContext.repos.users.findAuthById(auth.user.id);
      if (!user || !user.totpSecretEnc) {
        throw new ValidationError('TOTP setup has not been started.');
      }
      if (user.totpEnabled) {
        throw new ConflictError('Two-factor authentication is already enabled.');
      }

      const secret = decryptSecret(user.totpSecretEnc, ctx.keyManager, buildTotpAad(user.id));
      const check = verifyTotpCode(secret, request.body.code, {
        timestampMs: ctx.now().getTime(),
        lastUsedStep: user.totpLastStep,
      });
      if (!check.valid || check.matchedStep === null) {
        throw new AuthenticationError('Invalid TOTP verification code.');
      }

      ctx.dbContext.repos.users.updateTotp(user.id, {
        totpSecretEnc: user.totpSecretEnc,
        totpEnabled: true,
        totpLastStep: check.matchedStep,
      });

      recordAudit(ctx, request, {
        action: 'auth.totp_enabled',
        resourceType: 'user',
        resourceId: user.id,
        summary: 'Enabled TOTP two-factor authentication.',
      });

      return { totpEnabled: true as const };
    },
  );

  typed.post(
    '/api/v1/auth/totp/disable',
    {
      preHandler: [guards.requireAuth, guards.requireCsrf],
      config: { rateLimit: authRateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Disable TOTP 2FA (requires password and valid TOTP/recovery code)',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: z.object({
          currentPassword: z.string().min(1).max(1024),
          totpCode: z.string().trim().min(6).max(12).optional(),
          recoveryCode: z.string().trim().min(6).max(32).optional(),
        }),
        response: {
          200: z.object({ totpEnabled: z.literal(false) }),
        },
      },
    },
    async (request) => {
      const auth = request.auth!;
      const user = ctx.dbContext.repos.users.findAuthById(auth.user.id);
      if (!user) throw new AuthenticationError();
      if (!user.totpEnabled || !user.totpSecretEnc) {
        throw new ValidationError('Two-factor authentication is not enabled.');
      }

      const passwordOk = await verifyPassword(request.body.currentPassword, user.passwordHash);
      if (!passwordOk) throw new AuthenticationError('Current password is incorrect.');

      let secondFactorOk = false;
      if (request.body.totpCode) {
        const secret = decryptSecret(user.totpSecretEnc, ctx.keyManager, buildTotpAad(user.id));
        const res = verifyTotpCode(secret, request.body.totpCode, {
          timestampMs: ctx.now().getTime(),
          lastUsedStep: user.totpLastStep,
        });
        secondFactorOk = res.valid;
      } else if (request.body.recoveryCode) {
        secondFactorOk = consumeRecoveryCode(user.recoveryCodesJson, request.body.recoveryCode).matched;
      }

      if (!secondFactorOk) {
        throw new AuthenticationError('Valid TOTP or recovery code is required to disable 2FA.');
      }

      ctx.dbContext.repos.users.updateTotp(user.id, {
        totpSecretEnc: null,
        totpEnabled: false,
        totpLastStep: null,
        recoveryCodesJson: null,
      });

      recordAudit(ctx, request, {
        action: 'auth.totp_disabled',
        resourceType: 'user',
        resourceId: user.id,
        summary: 'Disabled TOTP two-factor authentication.',
      });

      return { totpEnabled: false as const };
    },
  );
}
