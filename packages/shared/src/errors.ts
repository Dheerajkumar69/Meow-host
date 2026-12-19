export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'AUTHENTICATION_REQUIRED'
  | 'AUTHORIZATION_DENIED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PATH_SECURITY_ERROR'
  | 'INVALID_STATE_TRANSITION'
  | 'CAPABILITY_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'ENCRYPTION_ERROR'
  | 'SSRF_BLOCKED'
  | 'GIT_ERROR'
  | 'ARCHIVE_SECURITY_ERROR'
  | 'RUNTIME_ERROR'
  | 'BUILD_ERROR'
  | 'INGRESS_ERROR'
  | 'DOMAIN_ERROR'
  | 'CERTIFICATE_ERROR'
  | 'INTERNAL_ERROR';

export interface PlatformErrorOptions {
  code: ErrorCode;
  statusCode: number;
  publicMessage: string;
  internalMessage?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class PlatformError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly publicMessage: string;
  public readonly details: Record<string, unknown> | undefined;

  constructor(options: PlatformErrorOptions) {
    super(options.internalMessage ?? options.publicMessage, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.publicMessage = options.publicMessage;
    this.details = options.details;
  }

  public toPublicJSON(): {
    error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
  } {
    const error: { code: ErrorCode; message: string; details?: Record<string, unknown> } = {
      code: this.code,
      message: this.publicMessage,
    };
    if (this.details !== undefined) {
      error.details = this.details;
    }
    return { error };
  }
}

export class ValidationError extends PlatformError {
  constructor(publicMessage: string, details?: Record<string, unknown>, cause?: unknown) {
    super({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      publicMessage,
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class AuthenticationError extends PlatformError {
  constructor(publicMessage = 'Authentication is required.', internalMessage?: string) {
    super({
      code: 'AUTHENTICATION_REQUIRED',
      statusCode: 401,
      publicMessage,
      ...(internalMessage !== undefined ? { internalMessage } : {}),
    });
  }
}

export class AuthorizationError extends PlatformError {
  constructor(publicMessage = 'You do not have permission to perform this action.', details?: Record<string, unknown>) {
    super({
      code: 'AUTHORIZATION_DENIED',
      statusCode: 403,
      publicMessage,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class NotFoundError extends PlatformError {
  constructor(resource: string, identifier?: string) {
    super({
      code: 'NOT_FOUND',
      statusCode: 404,
      publicMessage: identifier ? `${resource} '${identifier}' was not found.` : `${resource} was not found.`,
      details: identifier ? { resource, identifier } : { resource },
    });
  }
}

export class ConflictError extends PlatformError {
  constructor(publicMessage: string, details?: Record<string, unknown>) {
    super({
      code: 'CONFLICT',
      statusCode: 409,
      publicMessage,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class PathSecurityError extends PlatformError {
  constructor(publicMessage: string, internalMessage?: string) {
    super({
      code: 'PATH_SECURITY_ERROR',
      statusCode: 400,
      publicMessage,
      ...(internalMessage !== undefined ? { internalMessage } : {}),
    });
  }
}

export class StateTransitionError extends PlatformError {
  constructor(fromState: string, toState: string, entity = 'Deployment') {
    super({
      code: 'INVALID_STATE_TRANSITION',
      statusCode: 409,
      publicMessage: `${entity} cannot transition from '${fromState}' to '${toState}'.`,
      details: { entity, fromState, toState },
    });
  }
}

export class CapabilityError extends PlatformError {
  constructor(capability: string, reason: string) {
    super({
      code: 'CAPABILITY_UNAVAILABLE',
      statusCode: 501,
      publicMessage: `Capability '${capability}' is unavailable: ${reason}`,
      details: { capability, reason },
    });
  }
}

export class EncryptionKeyError extends PlatformError {
  constructor(publicMessage: string, internalMessage?: string, cause?: unknown) {
    super({
      code: 'ENCRYPTION_ERROR',
      statusCode: 500,
      publicMessage,
      ...(internalMessage !== undefined ? { internalMessage } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class SsrfBlockedError extends PlatformError {
  constructor(publicMessage: string, internalMessage?: string) {
    super({
      code: 'SSRF_BLOCKED',
      statusCode: 400,
      publicMessage,
      ...(internalMessage !== undefined ? { internalMessage } : {}),
    });
  }
}

export class RateLimitError extends PlatformError {
  constructor(publicMessage = 'Too many requests. Please try again later.', details?: Record<string, unknown>) {
    super({
      code: 'RATE_LIMITED',
      statusCode: 429,
      publicMessage,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class GitError extends PlatformError {
  constructor(
    publicMessage: string,
    options?: {
      statusCode?: number;
      internalMessage?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super({
      code: 'GIT_ERROR',
      statusCode: options?.statusCode ?? 400,
      publicMessage,
      ...(options?.internalMessage !== undefined
        ? { internalMessage: options.internalMessage }
        : {}),
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class ArchiveSecurityError extends PlatformError {
  constructor(
    publicMessage: string,
    internalMessage?: string,
    details?: Record<string, unknown>,
  ) {
    super({
      code: 'ARCHIVE_SECURITY_ERROR',
      statusCode: 400,
      publicMessage,
      ...(internalMessage !== undefined ? { internalMessage } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class RuntimeError extends PlatformError {
  constructor(
    publicMessage: string,
    options?: {
      statusCode?: number;
      internalMessage?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super({
      code: 'RUNTIME_ERROR',
      statusCode: options?.statusCode ?? 400,
      publicMessage,
      ...(options?.internalMessage !== undefined
        ? { internalMessage: options.internalMessage }
        : {}),
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class BuildError extends PlatformError {
  constructor(
    publicMessage: string,
    options?: {
      statusCode?: number;
      internalMessage?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super({
      code: 'BUILD_ERROR',
      statusCode: options?.statusCode ?? 400,
      publicMessage,
      ...(options?.internalMessage !== undefined
        ? { internalMessage: options.internalMessage }
        : {}),
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class IngressError extends PlatformError {
  constructor(
    publicMessage: string,
    options?: {
      statusCode?: number;
      internalMessage?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super({
      code: 'INGRESS_ERROR',
      statusCode: options?.statusCode ?? 502,
      publicMessage,
      ...(options?.internalMessage !== undefined
        ? { internalMessage: options.internalMessage }
        : {}),
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class DomainError extends PlatformError {
  constructor(
    publicMessage: string,
    options?: {
      statusCode?: number;
      internalMessage?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super({
      code: 'DOMAIN_ERROR',
      statusCode: options?.statusCode ?? 400,
      publicMessage,
      ...(options?.internalMessage !== undefined
        ? { internalMessage: options.internalMessage }
        : {}),
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class CertificateError extends PlatformError {
  constructor(
    publicMessage: string,
    options?: {
      statusCode?: number;
      internalMessage?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super({
      code: 'CERTIFICATE_ERROR',
      statusCode: options?.statusCode ?? 400,
      publicMessage,
      ...(options?.internalMessage !== undefined
        ? { internalMessage: options.internalMessage }
        : {}),
      ...(options?.details !== undefined ? { details: options.details } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}
