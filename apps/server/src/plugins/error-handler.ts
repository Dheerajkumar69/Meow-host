import crypto from 'node:crypto';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { PlatformError } from '@meowdeploy/shared';
import type { ServerContext } from '../context.js';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function registerRequestContextAndErrors(
  app: FastifyInstance,
  ctx: ServerContext,
  notFoundFallback?: ((request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>) | null,
): void {
  app.decorateRequest('auth', null);
  app.decorateRequest('requestId', '');

  app.addHook('onRequest', async (request, reply) => {
    const incoming = request.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming.trim())
        ? incoming.trim()
        : crypto.randomUUID();
    request.requestId = requestId;
    reply.header('x-request-id', requestId);
  });

  app.addHook('onResponse', async (request, reply) => {
    if (request.url.startsWith('/api/v1/health')) return;
    ctx.logger.info('http.request', {
      requestId: request.requestId,
      method: request.method,
      path: request.url.split('?')[0],
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
      actorId: request.auth?.user.id ?? null,
    });
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (notFoundFallback) {
      return notFoundFallback(request, reply);
    }
    return reply.status(404).send({
      error: {
        code: 'NOT_FOUND',
        message: `Route '${request.method} ${request.url.split('?')[0]}' was not found.`,
      },
    });
  });

  app.setErrorHandler(async (error: FastifyError | Error, request, reply) => {
    if (error instanceof PlatformError) {
      if (error.statusCode >= 500) {
        ctx.logger.error('http.platform_error', {
          requestId: request.requestId,
          code: error.code,
          statusCode: error.statusCode,
          message: error.message,
        });
      }
      return reply.status(error.statusCode).send(error.toPublicJSON());
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      const issues = error.validation.map((issue) => ({
        path: issue.instancePath || '',
        message: issue.message ?? 'Invalid value.',
      }));
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed.',
          details: { issues },
        },
      });
    }

    const maybeFastify = error as Partial<FastifyError>;
    if (maybeFastify.statusCode === 429) {
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests. Please slow down and try again.',
        },
      });
    }

    if (maybeFastify.statusCode === 413) {
      return reply.status(413).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request body exceeds the maximum allowed size.',
        },
      });
    }

    if (maybeFastify.statusCode === 400 || maybeFastify.statusCode === 415) {
      return reply.status(maybeFastify.statusCode).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Malformed request body or unsupported content type.',
        },
      });
    }

    if (maybeFastify.validation) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed.',
        },
      });
    }

    ctx.logger.error('http.unhandled_error', {
      requestId: request.requestId,
      method: request.method,
      path: request.url.split('?')[0],
      errorName: error.name,
      message: error.message,
    });

    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal server error occurred.',
      },
    });
  });
}
