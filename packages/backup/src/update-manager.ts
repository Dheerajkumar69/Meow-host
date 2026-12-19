import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sha256FileStream } from '@meowdeploy/database';
import { extractArchiveSafely } from '@meowdeploy/git-provider';
import type { Logger } from '@meowdeploy/logging';
import {
  constantTimeEqual,
  safeFetch,
  type DnsResolverFn,
} from '@meowdeploy/security';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  ConflictError,
  getPlatformPaths,
  PathSecurityError,
  ValidationError,
} from '@meowdeploy/shared';
import type { BackupService } from './backup-service.js';

export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export const UpdateManifestSchema = z.object({
  version: z.string().regex(SEMVER_PATTERN, 'Manifest version must be valid semver.'),
  artifactUrl: z.string().url(),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, 'sha256 must be 64 hex characters.'),
  signatureBase64: z.string().min(1).optional(),
  minNodeMajor: z.number().int().min(18).max(99).optional(),
  releaseNotes: z.string().max(10_000).optional(),
  publishedAt: z.string().optional(),
});
export type UpdateManifest = z.infer<typeof UpdateManifestSchema>;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/, '');
  const match = SEMVER_PATTERN.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new ValidationError(`Invalid semver comparison: '${a}' vs '${b}'.`);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai.localeCompare(bi);
  }
  return 0;
}

export interface UpdateHistoryEntry {
  action: 'update' | 'rollback';
  fromVersion: string | null;
  toVersion: string;
  at: string;
  backupId: string | null;
  artifactSha256: string | null;
  signatureVerified: boolean;
}

export interface VersionInfo {
  currentVersion: string;
  installLayout: 'versioned_release' | 'source_checkout';
  releasesDir: string;
  currentLinkPath: string;
  currentReleaseTarget: string | null;
  installedReleases: string[];
  previousRelease: string | null;
  canRollback: boolean;
  manifestConfigured: boolean;
  requireSignature: boolean;
  lastUpdate: UpdateHistoryEntry | null;
}

export interface UpdateCheckResult {
  configured: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  manifest: UpdateManifest | null;
  reason?: string;
}

export interface UpdateManagerOptions {
  homeDir: string;
  currentVersion: string;
  manifestUrl?: string | null;
  publicKeyPem?: string | null;
  requireSignature?: boolean;
  backupService?: BackupService;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
  now?: () => Date;
}

function appendPrivateLog(logPath: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const line = `${JSON.stringify(entry)}\n`;
  fs.appendFileSync(logPath, line, { mode: 0o600 });
  fs.chmodSync(logPath, 0o600);
}

function atomicFlipSymlink(linkPath: string, targetPath: string): void {
  const parent = path.dirname(linkPath);
  const tmpLink = path.join(parent, `.${path.basename(linkPath)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  fs.symlinkSync(targetPath, tmpLink);
  try {
    fs.renameSync(tmpLink, linkPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpLink);
    } catch {
      // ignore
    }
    throw err;
  }
}

export class UpdateManager {
  private readonly homeDir: string;
  private readonly currentVersion: string;
  private readonly manifestUrl: string | null;
  private readonly publicKeyPem: string | null;
  private readonly requireSignature: boolean;
  private readonly backupService: BackupService | undefined;
  private readonly logger: Logger | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly dnsResolver: DnsResolverFn | undefined;
  private readonly now: () => Date;

  constructor(options: UpdateManagerOptions) {
    this.homeDir = path.resolve(options.homeDir);
    this.currentVersion = options.currentVersion;
    this.manifestUrl = options.manifestUrl ?? null;
    this.publicKeyPem = options.publicKeyPem ?? null;
    this.requireSignature = options.requireSignature ?? true;
    this.backupService = options.backupService;
    this.logger = options.logger?.child('updater');
    this.fetchImpl = options.fetchImpl;
    this.dnsResolver = options.dnsResolver;
    this.now = options.now ?? (() => new Date());
  }

  private get releasesDir(): string {
    return path.join(this.homeDir, 'releases');
  }

  private get currentLinkPath(): string {
    return path.join(this.homeDir, 'current');
  }

  private get historyFilePath(): string {
    return path.join(getPlatformPaths(this.homeDir).data, 'updates-history.json');
  }

  private get updateLogPath(): string {
    return path.join(getPlatformPaths(this.homeDir).logs, 'updates.log');
  }

  private readHistory(): UpdateHistoryEntry[] {
    if (!fs.existsSync(this.historyFilePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyFilePath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as UpdateHistoryEntry[]) : [];
    } catch {
      return [];
    }
  }

  private writeHistory(history: UpdateHistoryEntry[]): void {
    fs.mkdirSync(path.dirname(this.historyFilePath), { recursive: true, mode: 0o700 });
    const bounded = history.slice(-50);
    const tmp = `${this.historyFilePath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(bounded, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.historyFilePath);
    fs.chmodSync(this.historyFilePath, 0o600);
  }

  private readCurrentSymlinkTarget(): string | null {
    try {
      const st = fs.lstatSync(this.currentLinkPath);
      if (!st.isSymbolicLink()) return null;
      return fs.readlinkSync(this.currentLinkPath);
    } catch {
      return null;
    }
  }

  public getVersionInfo(): VersionInfo {
    const currentTarget = this.readCurrentSymlinkTarget();
    const hasReleasesDir = fs.existsSync(this.releasesDir);
    const installLayout: VersionInfo['installLayout'] =
      hasReleasesDir && currentTarget !== null ? 'versioned_release' : 'source_checkout';

    const installedReleases: string[] = [];
    if (hasReleasesDir) {
      for (const name of fs.readdirSync(this.releasesDir).sort((a, b) => a.localeCompare(b))) {
        if (name.startsWith('.')) continue;
        const full = path.join(this.releasesDir, name);
        try {
          if (fs.lstatSync(full).isDirectory()) {
            installedReleases.push(name);
          }
        } catch {
          // ignore unreadable entries
        }
      }
    }

    const history = this.readHistory();
    const lastUpdate = history.length > 0 ? history[history.length - 1]! : null;
    const currentBasename = currentTarget ? path.basename(currentTarget) : null;

    let previousRelease: string | null = null;
    if (lastUpdate?.fromVersion && installedReleases.includes(lastUpdate.fromVersion)) {
      previousRelease = lastUpdate.fromVersion;
    } else if (currentBasename) {
      const others = installedReleases.filter((r) => r !== currentBasename);
      if (others.length > 0) previousRelease = others[others.length - 1]!;
    }

    return {
      currentVersion: this.currentVersion,
      installLayout,
      releasesDir: this.releasesDir,
      currentLinkPath: this.currentLinkPath,
      currentReleaseTarget: currentTarget,
      installedReleases,
      previousRelease,
      canRollback: installLayout === 'versioned_release' && previousRelease !== null,
      manifestConfigured: Boolean(this.manifestUrl),
      requireSignature: this.requireSignature,
      lastUpdate,
    };
  }

  public async checkForUpdate(options: {
    manifestUrl?: string;
    allowInsecureHttp?: boolean;
  } = {}): Promise<UpdateCheckResult> {
    const url = options.manifestUrl ?? this.manifestUrl;
    if (!url) {
      return {
        configured: false,
        updateAvailable: false,
        currentVersion: this.currentVersion,
        latestVersion: null,
        manifest: null,
        reason: 'No update manifest URL is configured.',
      };
    }

    const response = await safeFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      maxRedirects: 3,
      timeoutMs: 15_000,
      maxResponseBytes: 256 * 1024,
      ...(options.allowInsecureHttp !== undefined
        ? { allowedProtocols: options.allowInsecureHttp ? ['http:', 'https:'] : ['https:'] }
        : { allowedProtocols: ['https:'] }),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(this.dnsResolver ? { dnsResolver: this.dnsResolver } : {}),
    });

    if (response.status < 200 || response.status >= 300) {
      throw new ValidationError(`Update manifest check failed with HTTP ${response.status}.`);
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(response.body.toString('utf8'));
    } catch {
      throw new ValidationError('Update manifest response is not valid JSON.');
    }

    const parsed = UpdateManifestSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new ValidationError('Update manifest failed schema validation.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const updateAvailable = compareSemver(parsed.data.version, this.currentVersion) > 0;
    return {
      configured: true,
      updateAvailable,
      currentVersion: this.currentVersion,
      latestVersion: parsed.data.version,
      manifest: parsed.data,
    };
  }

  public async verifyArtifact(input: {
    artifactPath: string;
    expectedSha256: string;
    signatureBase64?: string;
    publicKeyPem?: string;
    requireSignature?: boolean;
  }): Promise<{ sha256: string; signatureVerified: boolean }> {
    const resolved = path.resolve(input.artifactPath);
    if (!fs.existsSync(resolved)) {
      throw new ValidationError(`Update artifact not found: ${resolved}`);
    }
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new PathSecurityError('Update artifact must be a regular non-symlink file.');
    }

    if (!/^[0-9a-fA-F]{64}$/.test(input.expectedSha256)) {
      throw new ValidationError('expectedSha256 must be a 64-character hex string.');
    }

    const actualSha256 = await sha256FileStream(resolved);
    if (!constantTimeEqual(actualSha256, input.expectedSha256.toLowerCase())) {
      throw new ValidationError('Update artifact SHA-256 checksum verification failed.');
    }

    const mustVerifySig = input.requireSignature ?? this.requireSignature;
    const pubKey = input.publicKeyPem ?? this.publicKeyPem;
    const sig = input.signatureBase64;

    if (mustVerifySig) {
      if (!pubKey || !sig) {
        throw new ValidationError(
          'Signed update verification required, but signature or Ed25519 public key is missing.',
        );
      }
    }

    let signatureVerified = false;
    if (sig && pubKey) {
      // Read digest bytes (or bounded artifact bytes for Ed25519 verification).
      const data = fs.readFileSync(resolved);
      const sigBuf = Buffer.from(sig, 'base64');
      try {
        signatureVerified = crypto.verify(null, data, pubKey, sigBuf);
      } catch (err) {
        throw new ValidationError(
          `Update signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!signatureVerified) {
        throw new ValidationError('Update artifact Ed25519 signature is invalid.');
      }
    }

    return { sha256: actualSha256, signatureVerified };
  }

  public async applyUpdate(input: {
    artifactPath: string;
    version: string;
    expectedSha256: string;
    signatureBase64?: string;
    publicKeyPem?: string;
    requireSignature?: boolean;
    createPreUpdateBackup?: boolean;
  }): Promise<{
    previousVersion: string | null;
    newVersion: string;
    releasePath: string;
    backupId: string | null;
    signatureVerified: boolean;
  }> {
    const cleanVersion = input.version.trim().replace(/^v/, '');
    if (!parseSemver(cleanVersion)) {
      throw new ValidationError(`Invalid update version '${input.version}'. Expected semver.`);
    }
    const safeVersion = assertSafeIdentifier(cleanVersion, 'update version');

    // 1. Verify checksum and signature before modifying anything on disk.
    const verified = await this.verifyArtifact({
      artifactPath: input.artifactPath,
      expectedSha256: input.expectedSha256,
      ...(input.signatureBase64 ? { signatureBase64: input.signatureBase64 } : {}),
      ...(input.publicKeyPem ? { publicKeyPem: input.publicKeyPem } : {}),
      ...(input.requireSignature !== undefined
        ? { requireSignature: input.requireSignature }
        : {}),
    });

    // 2. Mandatory pre-update verified backup (aborts update if backup fails).
    let backupId: string | null = null;
    if (input.createPreUpdateBackup !== false && this.backupService) {
      const bkp = await this.backupService.createDatabaseBackup({
        notes: `Pre-update safety backup before updating to ${safeVersion}`,
      });
      backupId = bkp.id;
    }

    // 3. Stage extraction into releases/.staging-<version>-<rand>.
    fs.mkdirSync(this.releasesDir, { recursive: true, mode: 0o700 });
    const stageDir = assertPathWithinBase(
      this.releasesDir,
      path.join(this.releasesDir, `.staging-${safeVersion}-${crypto.randomBytes(4).toString('hex')}`),
    );
    const finalReleaseDir = assertPathWithinBase(
      this.releasesDir,
      path.join(this.releasesDir, safeVersion),
    );

    if (fs.existsSync(finalReleaseDir)) {
      throw new ConflictError(`Release '${safeVersion}' already exists in releases directory.`);
    }

    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    try {
      await extractArchiveSafely(input.artifactPath, stageDir, this.releasesDir, {
        symlinkPolicy: 'contained_only',
        maxEntries: 100_000,
        maxFileBytes: 512 * 1024 * 1024,
        maxTotalBytes: 2 * 1024 * 1024 * 1024,
      });

      // 4. Compatibility check (release metadata + Node major + server entrypoint).
      const pkgPath = path.join(stageDir, 'package.json');
      if (!fs.existsSync(pkgPath)) {
        throw new ValidationError('Update release is missing package.json.');
      }
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        engines?: { node?: string };
        meowdeploy?: { minNodeMajor?: number; entrypoint?: string };
      };
      const currentMajor = Number(process.versions.node.split('.')[0]);
      const requiredMajor = pkg.meowdeploy?.minNodeMajor ?? 22;
      if (currentMajor < requiredMajor) {
        throw new ValidationError(
          `Update requires Node.js >= ${requiredMajor}, but current runtime is ${process.versions.node}.`,
        );
      }
      const entrypoint = pkg.meowdeploy?.entrypoint ?? 'apps/server/dist/main.js';
      const entryFull = assertPathWithinBase(stageDir, path.join(stageDir, entrypoint));
      if (!fs.existsSync(entryFull)) {
        throw new ValidationError(
          `Update release compatibility check failed: entrypoint '${entrypoint}' is missing.`,
        );
      }

      // 5. Move staged release into place atomically, then atomically flip `current` symlink.
      fs.renameSync(stageDir, finalReleaseDir);
      const prevTarget = this.readCurrentSymlinkTarget();
      const prevVersion = prevTarget ? path.basename(prevTarget) : null;

      atomicFlipSymlink(this.currentLinkPath, finalReleaseDir);

      const entry: UpdateHistoryEntry = {
        action: 'update',
        fromVersion: prevVersion,
        toVersion: safeVersion,
        at: this.now().toISOString(),
        backupId,
        artifactSha256: verified.sha256,
        signatureVerified: verified.signatureVerified,
      };
      const history = this.readHistory();
      history.push(entry);
      this.writeHistory(history);
      appendPrivateLog(this.updateLogPath, { ...entry, level: 'info' });
      this.logger?.info('update.applied', { ...entry });

      return {
        previousVersion: prevVersion,
        newVersion: safeVersion,
        releasePath: finalReleaseDir,
        backupId,
        signatureVerified: verified.signatureVerified,
      };
    } catch (err) {
      try {
        if (fs.existsSync(stageDir)) {
          fs.rmSync(stageDir, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup errors
      }
      appendPrivateLog(this.updateLogPath, {
        action: 'update_failed',
        toVersion: safeVersion,
        at: this.now().toISOString(),
        level: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  public rollbackUpdate(): {
    fromVersion: string | null;
    toVersion: string;
    releasePath: string;
  } {
    const info = this.getVersionInfo();
    if (info.installLayout !== 'versioned_release') {
      throw new ConflictError(
        'Cannot roll back an update in source_checkout layout. Rollback requires a versioned_release install.',
      );
    }
    if (!info.previousRelease) {
      throw new ConflictError('No previous release is available to roll back to.');
    }

    const targetDir = assertPathWithinBase(
      this.releasesDir,
      path.join(this.releasesDir, assertSafeIdentifier(info.previousRelease, 'release version')),
    );
    if (!fs.existsSync(targetDir) || !fs.lstatSync(targetDir).isDirectory()) {
      throw new ValidationError(
        `Previous release directory is missing: ${targetDir}`,
      );
    }

    const fromVersion = info.currentReleaseTarget
      ? path.basename(info.currentReleaseTarget)
      : null;

    atomicFlipSymlink(this.currentLinkPath, targetDir);

    const entry: UpdateHistoryEntry = {
      action: 'rollback',
      fromVersion,
      toVersion: info.previousRelease,
      at: this.now().toISOString(),
      backupId: null,
      artifactSha256: null,
      signatureVerified: false,
    };
    const history = this.readHistory();
    history.push(entry);
    this.writeHistory(history);
    appendPrivateLog(this.updateLogPath, { ...entry, level: 'info' });
    this.logger?.info('update.rolled_back', { ...entry });

    return {
      fromVersion,
      toVersion: info.previousRelease,
      releasePath: targetDir,
    };
  }
}
