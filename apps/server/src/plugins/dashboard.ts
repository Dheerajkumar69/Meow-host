import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerContext } from '../context.js';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const ASSET_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(MIME_TYPES));

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function sendJsonNotFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const cleanPath = request.url.split('?')[0] ?? request.url;
  return reply.status(404).send({
    error: {
      code: 'NOT_FOUND',
      message: `Route '${request.method} ${cleanPath}' was not found.`,
    },
  });
}

function safeDecodePath(rawPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }
  const rawSegments = decoded.split('/');
  for (const seg of rawSegments) {
    if (seg === '..' || seg === '.' || seg.startsWith('.')) {
      return null;
    }
  }
  const normalized = path.posix.normalize(decoded);
  if (!normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

function resolveContainedFile(distRoot: string, relativePosixPath: string): string | null {
  const stripped = relativePosixPath.replace(/^\/+/, '');
  const candidate = path.resolve(distRoot, stripped);
  if (candidate !== distRoot && !candidate.startsWith(distRoot + path.sep)) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (realPath !== distRoot && !realPath.startsWith(distRoot + path.sep)) {
    return null;
  }
  return realPath;
}

function serveFile(
  filePath: string,
  distRoot: string,
  reply: FastifyReply,
  method: string,
): FastifyReply {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const relPosix = path.relative(distRoot, filePath).split(path.sep).join('/');
  const isHashedAsset = relPosix.startsWith('assets/');

  reply.header('content-type', mimeType);
  reply.header('x-content-type-options', 'nosniff');
  reply.header(
    'cache-control',
    isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
  );

  if (method === 'HEAD') {
    const stat = fs.statSync(filePath);
    reply.header('content-length', String(stat.size));
    return reply.status(200).send();
  }

  return reply.status(200).send(fs.createReadStream(filePath));
}

export function isDashboardStaticPath(url: string): boolean {
  const pathname = url.split('?')[0] ?? '/';
  if (isApiPath(pathname)) return false;
  return (
    pathname.startsWith('/assets/') ||
    pathname === '/theme-init.js' ||
    pathname === '/favicon.svg'
  );
}

/**
 * Creates a hardened same-origin SPA handler for Fastify's single notFoundHandler.
 * Keeps all `/api/*` 404 responses strictly JSON while serving built dashboard
 * assets and falling back to `index.html` for client-side navigation routes.
 */
export function createDashboardNotFoundHandler(
  ctx: ServerContext,
): ((request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>) | null {
  const rawDir = ctx.dashboardDistDir;
  if (!rawDir) return null;

  let distRoot: string;
  let indexPath: string;
  try {
    distRoot = fs.realpathSync(rawDir);
    const candidateIndex = path.join(distRoot, 'index.html');
    const resolvedIndex = resolveContainedFile(distRoot, '/index.html');
    if (!resolvedIndex || resolvedIndex !== candidateIndex) {
      return null;
    }
    indexPath = resolvedIndex;
  } catch {
    return null;
  }

  ctx.logger.info('dashboard.static_enabled', { distRoot });

  return async (request, reply) => {
    const rawPathname = request.url.split('?')[0] ?? '/';
    if (isApiPath(rawPathname)) {
      return sendJsonNotFound(request, reply);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return sendJsonNotFound(request, reply);
    }

    const decodedPath = safeDecodePath(rawPathname);
    if (decodedPath === null) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request path.',
        },
      });
    }

    if (decodedPath === '/' || decodedPath === '/index.html') {
      return serveFile(indexPath, distRoot, reply, request.method);
    }

    const resolved = resolveContainedFile(distRoot, decodedPath);
    if (resolved) {
      return serveFile(resolved, distRoot, reply, request.method);
    }

    const ext = path.extname(decodedPath).toLowerCase();
    if (decodedPath.startsWith('/assets/') || (ext !== '' && ASSET_EXTENSIONS.has(ext))) {
      return sendJsonNotFound(request, reply);
    }

    return serveFile(indexPath, distRoot, reply, request.method);
  };
}
