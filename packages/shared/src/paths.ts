import fs from 'node:fs';
import path from 'node:path';
import { PathSecurityError } from './errors.js';

const SAFE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export function isSafeIdentifier(value: string): boolean {
  if (!SAFE_ID_PATTERN.test(value)) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  return true;
}

export function assertSafeIdentifier(value: string, label = 'identifier'): string {
  if (!isSafeIdentifier(value)) {
    throw new PathSecurityError(
      `Invalid ${label}. Use lowercase letters, digits, hyphens, underscores, or single dots (max 64 chars).`,
      `Rejected unsafe ${label}: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function isWithinDirectory(baseDir: string, candidatePath: string): boolean {
  const rel = path.relative(baseDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveNearestRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const realBase = fs.realpathSync(current);
      return trailing.length === 0 ? realBase : path.join(realBase, ...trailing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

export function assertPathWithinBase(baseDir: string, candidatePath: string): string {
  if (baseDir.includes('\0') || candidatePath.includes('\0')) {
    throw new PathSecurityError('Path must not contain null bytes.');
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);

  if (!isWithinDirectory(resolvedBase, resolvedCandidate)) {
    throw new PathSecurityError(
      'Resolved path escapes its allowed base directory.',
      `Path ${resolvedCandidate} escapes ${resolvedBase}`,
    );
  }

  const realBase = resolveNearestRealPath(resolvedBase);
  const realCandidate = resolveNearestRealPath(resolvedCandidate);

  if (!isWithinDirectory(realBase, realCandidate)) {
    throw new PathSecurityError(
      'Path target escapes its allowed base directory via symlink.',
      `Real path ${realCandidate} escapes ${realBase}`,
    );
  }

  return resolvedCandidate;
}

export function resolveSafePath(baseDir: string, ...segments: string[]): string {
  if (baseDir.includes('\0')) {
    throw new PathSecurityError('Base path must not contain null bytes.');
  }
  const resolvedBase = path.resolve(baseDir);

  for (const segment of segments) {
    if (segment.includes('\0')) {
      throw new PathSecurityError('Path segment must not contain null bytes.');
    }
    if (path.isAbsolute(segment)) {
      throw new PathSecurityError(
        'Absolute path segments are not allowed.',
        `Rejected absolute segment: ${segment}`,
      );
    }
  }

  const joined = path.resolve(resolvedBase, ...segments);
  return assertPathWithinBase(resolvedBase, joined);
}

export interface PlatformPaths {
  root: string;
  bin: string;
  config: string;
  data: string;
  databaseFile: string;
  databaseBackups: string;
  encryption: string;
  apps: string;
  runtimes: string;
  buildCache: string;
  artifacts: string;
  temp: string;
  logs: string;
  certificates: string;
  backups: string;
  agent: string;
  agentSocket: string;
}

export interface AppPaths {
  root: string;
  source: string;
  releases: string;
  shared: string;
  current: string;
  logs: string;
}

export function getPlatformPaths(homeDir: string): PlatformPaths {
  const root = path.resolve(homeDir);
  const data = path.join(root, 'data');
  const agent = path.join(root, 'agent');

  return {
    root,
    bin: path.join(root, 'bin'),
    config: path.join(root, 'config'),
    data,
    databaseFile: path.join(data, 'platform.db'),
    databaseBackups: path.join(data, 'backups'),
    encryption: path.join(data, 'encryption'),
    apps: path.join(root, 'apps'),
    runtimes: path.join(root, 'runtimes'),
    buildCache: path.join(root, 'build-cache'),
    artifacts: path.join(root, 'artifacts'),
    temp: path.join(root, 'temp'),
    logs: path.join(root, 'logs'),
    certificates: path.join(root, 'certificates'),
    backups: path.join(root, 'backups'),
    agent,
    agentSocket: path.join(agent, 'supervisor.sock'),
  };
}

export function getAppPaths(homeDir: string, appId: string): AppPaths {
  const safeAppId = assertSafeIdentifier(appId, 'appId');
  const platformPaths = getPlatformPaths(homeDir);
  const root = resolveSafePath(platformPaths.apps, safeAppId);

  return {
    root,
    source: path.join(root, 'source'),
    releases: path.join(root, 'releases'),
    shared: path.join(root, 'shared'),
    current: path.join(root, 'current'),
    logs: path.join(root, 'logs'),
  };
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

export function ensurePlatformDirectories(homeDir: string): PlatformPaths {
  const paths = getPlatformPaths(homeDir);

  ensurePrivateDir(paths.root);
  for (const dir of [
    paths.bin,
    paths.config,
    paths.data,
    paths.databaseBackups,
    paths.encryption,
    paths.apps,
    paths.runtimes,
    paths.buildCache,
    paths.artifacts,
    paths.temp,
    paths.logs,
    paths.certificates,
    paths.backups,
    paths.agent,
  ]) {
    ensurePrivateDir(dir);
  }

  return paths;
}

export function ensureAppDirectories(homeDir: string, appId: string): AppPaths {
  const paths = getAppPaths(homeDir, appId);
  ensurePrivateDir(paths.root);
  for (const dir of [paths.source, paths.releases, paths.shared, paths.logs]) {
    ensurePrivateDir(dir);
  }
  return paths;
}
