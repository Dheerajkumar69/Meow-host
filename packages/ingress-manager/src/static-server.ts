import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { assertPathWithinBase } from '@meowdeploy/shared';
import { sanitizeHeaderValue } from './forwarded-headers.js';
import type { StaticRouteConfig } from './types.js';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.map',
  '.txt',
  '.xml',
  '.svg',
  '.webmanifest',
  '.wasm',
]);

const BLOCKED_FILENAMES: ReadonlySet<string> = new Set([
  '.meowdeploy-release.json',
]);

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function isHiddenOrBlocked(relPath: string): boolean {
  const segments = relPath.split('/').filter(Boolean);
  for (const seg of segments) {
    if (BLOCKED_FILENAMES.has(seg.toLowerCase())) return true;
    // Block all dotfiles/dotdirs (e.g. .env, .git, .htaccess) except /.well-known
    if (seg.startsWith('.') && seg !== '.well-known') return true;
  }
  return false;
}

function applyCustomHeaders(
  res: http.ServerResponse,
  headers?: Record<string, string>,
): void {
  if (!headers) return;
  for (const [k, v] of Object.entries(headers)) {
    const cleanKey = k.trim();
    if (!cleanKey || /[^a-zA-Z0-9-]/.test(cleanKey)) continue;
    const cleanVal = sanitizeHeaderValue(v);
    if (cleanVal === null) continue;
    res.setHeader(cleanKey, cleanVal);
  }
}

function resolveContainedFile(
  rootDir: string,
  allowedBaseDir: string,
  relPath: string,
): { filePath: string; stat: fs.Stats } | null {
  let realRoot: string;
  try {
    const safeRoot = assertPathWithinBase(allowedBaseDir, rootDir);
    realRoot = fs.realpathSync(safeRoot);
  } catch {
    return null;
  }

  const candidate = path.resolve(realRoot, `.${path.sep}${relPath}`);
  try {
    assertPathWithinBase(realRoot, candidate);
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      const realTarget = fs.realpathSync(candidate);
      assertPathWithinBase(realRoot, realTarget);
      const targetStat = fs.statSync(realTarget);
      if (!targetStat.isFile()) return null;
      return { filePath: realTarget, stat: targetStat };
    }
    if (!lstat.isFile()) return null;
    return { filePath: candidate, stat: lstat };
  } catch {
    return null;
  }
}

function parseSingleByteRange(
  rangeHeader: string | undefined,
  fileSize: number,
): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return 'invalid';

  const startStr = match[1]!;
  const endStr = match[2]!;
  if (!startStr && !endStr) return 'invalid';

  if (!startStr) {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, fileSize - suffix), end: Math.max(0, fileSize - 1) };
  }

  const start = Number.parseInt(startStr, 10);
  const end = endStr ? Number.parseInt(endStr, 10) : fileSize - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= fileSize ||
    end < start
  ) {
    return 'invalid';
  }
  return { start, end: Math.min(end, fileSize - 1) };
}

function pickEncoding(req: http.IncomingMessage, filePath: string, size: number): 'br' | 'gzip' | null {
  if (size < 256) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!COMPRESSIBLE_EXTENSIONS.has(ext)) return null;
  const acceptRaw = req.headers['accept-encoding'];
  const accept = (Array.isArray(acceptRaw) ? acceptRaw.join(',') : acceptRaw ?? '').toLowerCase();
  if (accept.includes('br')) return 'br';
  if (accept.includes('gzip')) return 'gzip';
  return null;
}

function wantsHtmlFallback(req: http.IncomingMessage, relPath: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const lastSegment = relPath.split('/').pop() ?? '';
  if (lastSegment.includes('.')) return false;
  const acceptRaw = req.headers.accept;
  const accept = (Array.isArray(acceptRaw) ? acceptRaw.join(',') : acceptRaw ?? '').toLowerCase();
  return accept === '' || accept.includes('text/html') || accept.includes('*/*');
}

function cacheControlFor(relPath: string, config: StaticRouteConfig): string {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.html' || ext === '.htm' || relPath === '' || relPath.endsWith('/index.html')) {
    return config.cacheControl ?? 'no-cache, must-revalidate';
  }
  if (relPath.startsWith('assets/') || /\.[a-f0-9]{8,}\./i.test(path.basename(relPath))) {
    return config.immutableAssetCacheControl ?? 'public, max-age=31536000, immutable';
  }
  return config.cacheControl ?? 'public, max-age=3600';
}

function serveErrorPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  statusCode: 404 | 500,
  config: StaticRouteConfig,
  fallbackMessage: string,
): number {
  const errorFile = statusCode === 404 ? (config.custom404Page ?? '404.html') : (config.custom500Page ?? '500.html');
  const resolved = !isHiddenOrBlocked(errorFile)
    ? resolveContainedFile(config.rootDir, config.allowedBaseDir, errorFile)
    : null;

  applyCustomHeaders(res, config.customHeaders);
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (resolved) {
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': String(resolved.stat.size),
    });
    if (req.method === 'HEAD') {
      res.end();
      return 0;
    }
    const stream = fs.createReadStream(resolved.filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
    return resolved.stat.size;
  }

  const body = Buffer.from(fallbackMessage, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Length': String(body.byteLength),
  });
  if (req.method === 'HEAD') {
    res.end();
    return 0;
  }
  res.end(body);
  return body.byteLength;
}

export async function serveStaticRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: StaticRouteConfig,
  extraHeaders?: Record<string, string>,
): Promise<{ statusCode: number; bytesOut: number }> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const body = Buffer.from('Method Not Allowed', 'utf8');
    res.writeHead(405, {
      Allow: 'GET, HEAD',
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(body.byteLength),
    });
    res.end(body);
    return { statusCode: 405, bytesOut: body.byteLength };
  }

  let pathname: string;
  try {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    const body = Buffer.from('Bad Request', 'utf8');
    res.writeHead(400, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(body.byteLength),
    });
    res.end(body);
    return { statusCode: 400, bytesOut: body.byteLength };
  }

  if (pathname.includes('\0') || pathname.includes('\\') || pathname.split('/').includes('..')) {
    const bytesOut = serveErrorPage(req, res, 404, config, 'Not Found');
    return { statusCode: 404, bytesOut };
  }

  const normalizedRel = path.posix.normalize(pathname).replace(/^\/+/, '');
  if (normalizedRel.startsWith('..') || isHiddenOrBlocked(normalizedRel)) {
    const bytesOut = serveErrorPage(req, res, 404, config, 'Not Found');
    return { statusCode: 404, bytesOut };
  }

  let targetRel = normalizedRel === '' ? 'index.html' : normalizedRel;
  let resolved = resolveContainedFile(config.rootDir, config.allowedBaseDir, targetRel);

  if (!resolved && !targetRel.endsWith('.html')) {
    const dirIndexRel = `${targetRel.replace(/\/+$/, '')}/index.html`;
    if (!isHiddenOrBlocked(dirIndexRel)) {
      const dirIndex = resolveContainedFile(config.rootDir, config.allowedBaseDir, dirIndexRel);
      if (dirIndex) {
        resolved = dirIndex;
        targetRel = dirIndexRel;
      }
    }
  }

  if (!resolved && config.spaFallback !== false && wantsHtmlFallback(req, normalizedRel)) {
    const spaIndex = resolveContainedFile(config.rootDir, config.allowedBaseDir, 'index.html');
    if (spaIndex) {
      resolved = spaIndex;
      targetRel = 'index.html';
    }
  }

  if (!resolved) {
    const bytesOut = serveErrorPage(req, res, 404, config, 'Not Found');
    return { statusCode: 404, bytesOut };
  }

  const etag = `W/"${resolved.stat.size.toString(16)}-${Math.floor(resolved.stat.mtimeMs).toString(16)}"`;
  const lastModified = resolved.stat.mtime.toUTCString();
  const contentType = getMimeType(resolved.filePath);
  const cacheControl = cacheControlFor(targetRel, config);

  applyCustomHeaders(res, config.customHeaders);
  applyCustomHeaders(res, extraHeaders);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Vary', 'Accept-Encoding');

  const ifNoneMatch = req.headers['if-none-match'];
  const ifModifiedSince = req.headers['if-modified-since'];
  if (
    (typeof ifNoneMatch === 'string' && ifNoneMatch === etag) ||
    (typeof ifModifiedSince === 'string' &&
      Number.isFinite(Date.parse(ifModifiedSince)) &&
      Math.floor(resolved.stat.mtimeMs / 1000) * 1000 <= Date.parse(ifModifiedSince))
  ) {
    res.writeHead(304);
    res.end();
    return { statusCode: 304, bytesOut: 0 };
  }

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const range = parseSingleByteRange(rangeHeader, resolved.stat.size);
  if (range === 'invalid') {
    res.writeHead(416, {
      'Content-Range': `bytes */${resolved.stat.size}`,
    });
    res.end();
    return { statusCode: 416, bytesOut: 0 };
  }

  if (range) {
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${range.start}-${range.end}/${resolved.stat.size}`,
      'Content-Length': String(length),
    });
    if (req.method === 'HEAD') {
      res.end();
      return { statusCode: 206, bytesOut: 0 };
    }
    return new Promise((resolve) => {
      let bytesOut = 0;
      const stream = fs.createReadStream(resolved!.filePath, { start: range.start, end: range.end });
      stream.on('data', (chunk) => {
        bytesOut += chunk.length;
      });
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
        resolve({ statusCode: res.statusCode, bytesOut });
      });
      stream.on('end', () => resolve({ statusCode: 206, bytesOut }));
      stream.pipe(res);
    });
  }

  const encoding = pickEncoding(req, resolved.filePath, resolved.stat.size);
  if (encoding) {
    res.setHeader('Content-Encoding', encoding);
    res.writeHead(200, { 'Content-Type': contentType });
    if (req.method === 'HEAD') {
      res.end();
      return { statusCode: 200, bytesOut: 0 };
    }
    return new Promise((resolve) => {
      let bytesOut = 0;
      const fileStream = fs.createReadStream(resolved!.filePath);
      const compressor =
        encoding === 'br'
          ? zlib.createBrotliCompress({
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : zlib.createGzip({ level: 5 });

      const onError = () => {
        fileStream.destroy();
        compressor.destroy();
        if (!res.headersSent) res.writeHead(500);
        res.end();
        resolve({ statusCode: res.statusCode, bytesOut });
      };

      fileStream.on('error', onError);
      compressor.on('error', onError);
      compressor.on('data', (chunk: Buffer) => {
        bytesOut += chunk.length;
      });
      res.on('finish', () => resolve({ statusCode: 200, bytesOut }));
      fileStream.pipe(compressor).pipe(res);
    });
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(resolved.stat.size),
  });
  if (req.method === 'HEAD') {
    res.end();
    return { statusCode: 200, bytesOut: 0 };
  }

  return new Promise((resolve) => {
    let bytesOut = 0;
    const stream = fs.createReadStream(resolved!.filePath);
    stream.on('data', (chunk) => {
      bytesOut += chunk.length;
    });
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
      resolve({ statusCode: res.statusCode, bytesOut });
    });
    stream.on('end', () => resolve({ statusCode: 200, bytesOut }));
    stream.pipe(res);
  });
}
