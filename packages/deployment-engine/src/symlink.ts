import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  type AppPaths,
} from '@meowdeploy/shared';

export function readCurrentReleaseId(appPaths: AppPaths): string | null {
  try {
    const stat = fs.lstatSync(appPaths.current);
    if (!stat.isSymbolicLink()) return null;
    const rawTarget = fs.readlinkSync(appPaths.current);
    const resolved = path.resolve(path.dirname(appPaths.current), rawTarget);
    const rel = path.relative(appPaths.releases, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel === '') {
      return null;
    }
    const releaseId = rel.split(path.sep)[0];
    return releaseId && releaseId.length > 0 ? releaseId : null;
  } catch {
    return null;
  }
}

/**
 * Atomically switches `appPaths.current` to point at `releases/<releaseId>`
 * using a relative temporary symlink and POSIX `rename(2)`.
 */
export function promoteReleaseSymlink(appPaths: AppPaths, releaseId: string): {
  previousReleaseId: string | null;
} {
  const safeReleaseId = assertSafeIdentifier(releaseId, 'releaseId');
  const releaseDir = assertPathWithinBase(
    appPaths.releases,
    path.join(appPaths.releases, safeReleaseId),
  );
  if (!fs.existsSync(releaseDir) || !fs.statSync(releaseDir).isDirectory()) {
    throw new Error(`Release directory '${releaseDir}' does not exist.`);
  }

  const previousReleaseId = readCurrentReleaseId(appPaths);
  const relativeTarget = path.join('releases', safeReleaseId);
  const tmpLink = path.join(
    appPaths.root,
    `.current.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );

  try {
    fs.symlinkSync(relativeTarget, tmpLink);
    fs.renameSync(tmpLink, appPaths.current);
    return { previousReleaseId };
  } catch (err) {
    try {
      fs.rmSync(tmpLink, { force: true });
    } catch {
      // Ignore temp cleanup error.
    }
    throw err;
  }
}

export function restoreReleaseSymlink(
  appPaths: AppPaths,
  previousReleaseId: string | null,
): void {
  if (!previousReleaseId) {
    try {
      const stat = fs.lstatSync(appPaths.current);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(appPaths.current);
      }
    } catch {
      // Ignore if absent.
    }
    return;
  }
  const prevDir = path.join(appPaths.releases, previousReleaseId);
  if (fs.existsSync(prevDir)) {
    promoteReleaseSymlink(appPaths, previousReleaseId);
  }
}

export function pruneOldReleases(
  appPaths: AppPaths,
  retentionCount: number,
  protectedReleaseIds: ReadonlySet<string>,
): string[] {
  if (!fs.existsSync(appPaths.releases)) return [];

  const entries: Array<{ id: string; dir: string; mtimeMs: number }> = [];
  for (const dirent of fs.readdirSync(appPaths.releases, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const dir = path.join(appPaths.releases, dirent.name);
    try {
      const stat = fs.statSync(dir);
      entries.push({ id: dirent.name, dir, mtimeMs: stat.mtimeMs });
    } catch {
      // Skip unreadable entry.
    }
  }

  // Newest first.
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keepCount = Math.max(2, retentionCount);
  const removed: string[] = [];

  for (let i = keepCount; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (protectedReleaseIds.has(entry.id)) continue;
    try {
      const safeDir = assertPathWithinBase(appPaths.releases, entry.dir);
      fs.rmSync(safeDir, { recursive: true, force: true });
      removed.push(entry.id);
    } catch {
      // Non-fatal cleanup failure.
    }
  }

  return removed;
}
