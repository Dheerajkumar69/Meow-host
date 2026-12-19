import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  getPlatformPaths,
} from '@meowdeploy/shared';

export interface BuildCacheKeyInput {
  lockfileContent?: string | Buffer | null;
  lockfileName?: string | null;
  runtimeName: string;
  runtimeVersion?: string | null;
  packageManager?: string | null;
  packageManagerVersion?: string | null;
  rootDirectory?: string;
  installCommand?: readonly string[] | string | null;
  buildCommand?: readonly string[] | string | null;
  outputDirectory?: string | null;
  platform?: string;
  arch?: string;
}

export interface BuildCacheEntryMetadata {
  key: string;
  createdAt: string;
  lastAccessedAt: string;
  sizeBytes: number;
  label?: string;
}

export interface BuildCacheStats {
  entryCount: number;
  totalBytes: number;
  entries: BuildCacheEntryMetadata[];
}

export interface BuildCachePruneOptions {
  maxTotalBytes?: number;
  maxAgeMs?: number;
  keepCount?: number;
}

export interface BuildCachePruneResult {
  removedCount: number;
  freedBytes: number;
  remainingCount: number;
  remainingBytes: number;
}

const DEFAULT_LOCK_STALE_MS = 60_000;
const LOCK_WAIT_POLL_MS = 25;

export function computeBuildCacheKey(input: BuildCacheKeyInput): string {
  const lockHash =
    input.lockfileContent !== undefined && input.lockfileContent !== null
      ? crypto.createHash('sha256').update(input.lockfileContent).digest('hex')
      : 'none';

  const canonical = JSON.stringify({
    v: 1,
    lockfileName: input.lockfileName ?? null,
    lockHash,
    runtimeName: input.runtimeName,
    runtimeVersion: input.runtimeVersion ?? 'host',
    packageManager: input.packageManager ?? null,
    packageManagerVersion: input.packageManagerVersion ?? null,
    rootDirectory: input.rootDirectory ?? '.',
    installCommand: input.installCommand ?? null,
    buildCommand: input.buildCommand ?? null,
    outputDirectory: input.outputDirectory ?? null,
    platform: input.platform ?? os.platform(),
    arch: input.arch ?? os.arch(),
  });

  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

function measureDirSize(dirPath: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      total += measureDirSize(full);
    } else if (stat.isFile()) {
      total += stat.size;
    }
  }
  return total;
}

/**
 * Recursively copies a directory while rejecting symlinks whose target escapes
 * `sourceRoot` and preserving safe permissions.
 */
export function copyDirectorySafely(
  srcDir: string,
  destDir: string,
  sourceRoot: string = srcDir,
): number {
  const realRoot = fs.realpathSync(sourceRoot);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  let bytesCopied = 0;

  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = fs.lstatSync(srcPath);

    if (stat.isSymbolicLink()) {
      const rawTarget = fs.readlinkSync(srcPath);
      if (path.isAbsolute(rawTarget)) {
        // Skip/reject absolute symlinks escaping root.
        continue;
      }
      const resolved = path.resolve(path.dirname(srcPath), rawTarget);
      if (fs.existsSync(resolved)) {
        const realTarget = fs.realpathSync(resolved);
        const rel = path.relative(realRoot, realTarget);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          continue;
        }
      }
      fs.symlinkSync(rawTarget, destPath);
      continue;
    }

    if (stat.isDirectory()) {
      bytesCopied += copyDirectorySafely(srcPath, destPath, sourceRoot);
      continue;
    }

    if (stat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      const safeMode = (stat.mode & 0o0755) | 0o0600;
      fs.chmodSync(destPath, safeMode);
      bytesCopied += stat.size;
    }
  }

  return bytesCopied;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class BuildCacheManager {
  private readonly cacheDir: string;
  private readonly locksDir: string;
  private readonly inProcessLocks = new Map<string, Promise<unknown>>();
  private readonly lockStaleMs: number;

  constructor(homeDir: string, options?: { lockStaleMs?: number }) {
    this.cacheDir = getPlatformPaths(homeDir).buildCache;
    this.locksDir = path.join(this.cacheDir, '.locks');
    this.lockStaleMs = options?.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.locksDir, { recursive: true, mode: 0o700 });
  }

  public getCacheDir(): string {
    return this.cacheDir;
  }

  private entryDir(key: string): string {
    const safeKey = assertSafeIdentifier(key, 'cacheKey');
    return assertPathWithinBase(this.cacheDir, path.join(this.cacheDir, safeKey));
  }

  private async withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const safeKey = assertSafeIdentifier(key, 'cacheKey');
    const prev = this.inProcessLocks.get(safeKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inProcessLocks.set(safeKey, prev.then(() => current));

    await prev;

    const lockFile = path.join(this.locksDir, `${safeKey}.lock`);
    const deadline = Date.now() + 30_000;
    let fd: number | null = null;

    try {
      while (fd === null) {
        try {
          fd = fs.openSync(lockFile, 'wx', 0o600);
          fs.writeSync(fd, `${process.pid}:${Date.now()}`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          try {
            const stat = fs.statSync(lockFile);
            if (Date.now() - stat.mtimeMs > this.lockStaleMs) {
              fs.rmSync(lockFile, { force: true });
              continue;
            }
          } catch {
            continue;
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for build cache lock '${safeKey}'.`);
          }
          await sleep(LOCK_WAIT_POLL_MS);
        }
      }

      return await fn();
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore.
        }
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {
          // Ignore.
        }
      }
      release();
      if (this.inProcessLocks.get(safeKey) === current) {
        this.inProcessLocks.delete(safeKey);
      }
    }
  }

  public async has(key: string): Promise<boolean> {
    const dir = this.entryDir(key);
    return fs.existsSync(path.join(dir, 'payload')) && fs.existsSync(path.join(dir, 'metadata.json'));
  }

  public async get(key: string, targetDir: string, allowedTargetBase: string): Promise<boolean> {
    const safeTarget = assertPathWithinBase(allowedTargetBase, targetDir);
    return this.withKeyLock(key, async () => {
      const dir = this.entryDir(key);
      const payloadDir = path.join(dir, 'payload');
      const metaPath = path.join(dir, 'metadata.json');
      if (!fs.existsSync(payloadDir) || !fs.existsSync(metaPath)) {
        return false;
      }
      copyDirectorySafely(payloadDir, safeTarget, payloadDir);
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as BuildCacheEntryMetadata;
        meta.lastAccessedAt = new Date().toISOString();
        const tmpMeta = `${metaPath}.tmp-${process.pid}`;
        fs.writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), { mode: 0o600 });
        fs.renameSync(tmpMeta, metaPath);
      } catch {
        // Non-fatal metadata touch.
      }
      return true;
    });
  }

  public async put(
    key: string,
    sourceDir: string,
    allowedSourceBase: string,
    options?: { label?: string },
  ): Promise<BuildCacheEntryMetadata> {
    const safeSource = assertPathWithinBase(allowedSourceBase, sourceDir);
    return this.withKeyLock(key, async () => {
      const destDir = this.entryDir(key);
      const stagingDir = fs.mkdtempSync(path.join(this.cacheDir, `.tmp-${key.slice(0, 8)}-`));
      fs.chmodSync(stagingDir, 0o700);
      const backupDir = `${destDir}.prev-${process.pid}-${Date.now()}`;

      try {
        const payloadDir = path.join(stagingDir, 'payload');
        const sizeBytes = copyDirectorySafely(safeSource, payloadDir, safeSource);
        const now = new Date().toISOString();
        const meta: BuildCacheEntryMetadata = {
          key,
          createdAt: now,
          lastAccessedAt: now,
          sizeBytes,
          ...(options?.label ? { label: options.label } : {}),
        };
        fs.writeFileSync(path.join(stagingDir, 'metadata.json'), JSON.stringify(meta, null, 2), {
          mode: 0o600,
        });

        let movedPrev = false;
        try {
          if (fs.existsSync(destDir)) {
            fs.renameSync(destDir, backupDir);
            movedPrev = true;
          }
          fs.renameSync(stagingDir, destDir);
          if (movedPrev) {
            fs.rmSync(backupDir, { recursive: true, force: true });
          }
        } catch (swapErr) {
          if (movedPrev && fs.existsSync(backupDir) && !fs.existsSync(destDir)) {
            try {
              fs.renameSync(backupDir, destDir);
            } catch {
              // Keep backup intact.
            }
          }
          throw swapErr;
        }
        return meta;
      } finally {
        if (fs.existsSync(stagingDir)) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }
      }
    });
  }

  public getStats(): BuildCacheStats {
    const entries: BuildCacheEntryMetadata[] = [];
    let totalBytes = 0;

    if (!fs.existsSync(this.cacheDir)) {
      return { entryCount: 0, totalBytes: 0, entries: [] };
    }

    for (const item of fs.readdirSync(this.cacheDir, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name.startsWith('.')) continue;
      const dir = path.join(this.cacheDir, item.name);
      const metaPath = path.join(dir, 'metadata.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as BuildCacheEntryMetadata;
        const sizeBytes =
          typeof meta.sizeBytes === 'number' && Number.isFinite(meta.sizeBytes)
            ? meta.sizeBytes
            : measureDirSize(dir);
        entries.push({ ...meta, sizeBytes });
        totalBytes += sizeBytes;
      } catch {
        // Ignore corrupted metadata entry.
      }
    }

    entries.sort((a, b) => a.lastAccessedAt.localeCompare(b.lastAccessedAt));
    return { entryCount: entries.length, totalBytes, entries };
  }

  public prune(options: BuildCachePruneOptions = {}): BuildCachePruneResult {
    const stats = this.getStats();
    const entries = [...stats.entries]; // oldest accessed first
    let removedCount = 0;
    let freedBytes = 0;
    const now = Date.now();

    const removeEntry = (entry: BuildCacheEntryMetadata) => {
      const dir = this.entryDir(entry.key);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removedCount += 1;
        freedBytes += entry.sizeBytes;
      }
    };

    const remaining: BuildCacheEntryMetadata[] = [];
    for (const entry of entries) {
      if (options.maxAgeMs !== undefined) {
        const age = now - new Date(entry.lastAccessedAt).getTime();
        if (age > options.maxAgeMs) {
          removeEntry(entry);
          continue;
        }
      }
      remaining.push(entry);
    }

    if (options.keepCount !== undefined) {
      while (remaining.length > options.keepCount) {
        const oldest = remaining.shift()!;
        removeEntry(oldest);
      }
    }

    let currentBytes = remaining.reduce((sum, e) => sum + e.sizeBytes, 0);
    if (options.maxTotalBytes !== undefined) {
      while (currentBytes > options.maxTotalBytes && remaining.length > 0) {
        const oldest = remaining.shift()!;
        removeEntry(oldest);
        currentBytes -= oldest.sizeBytes;
      }
    }

    return {
      removedCount,
      freedBytes,
      remainingCount: remaining.length,
      remainingBytes: currentBytes,
    };
  }

  public clear(): BuildCachePruneResult {
    return this.prune({ keepCount: 0 });
  }
}
