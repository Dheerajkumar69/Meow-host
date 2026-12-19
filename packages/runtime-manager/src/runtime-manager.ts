import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RuntimesRepository, RuntimeVersionRecord } from '@meowdeploy/database';
import {
  extractArchiveSafely,
  type ArchiveFormat,
} from '@meowdeploy/git-provider';
import { safeFetch } from '@meowdeploy/security';
import {
  assertPathWithinBase,
  ConflictError,
  getPlatformPaths,
  NotFoundError,
  runSafeCommand,
  RuntimeError,
} from '@meowdeploy/shared';
import {
  assertValidRuntimeVersion,
  getRuntimeAdapter,
  type SupportedRuntimeName,
} from './adapters.js';
import {
  detectHostPlatform,
  isGlibcCompatible,
  normalizeTargetArch,
  type HostPlatformInfo,
} from './system-info.js';

export interface CustomRuntimeSource {
  archivePath?: string;
  archiveUrl?: string;
  archiveFormat: ArchiveFormat;
  expectedSha256: string;
  stripComponents?: number;
  binaryRelPath: string;
  binDirRelPath?: string;
  smokeTestArgs?: readonly string[];
  glibcMin?: string | null;
}

export interface InstallRuntimeRequest {
  runtimeName: SupportedRuntimeName;
  version: string;
  arch?: string;
  maxDownloadBytes?: number;
  timeoutMs?: number;
  /** Internal/mirror/test override with mandatory SHA-256 verification. Never expose unvalidated over HTTP. */
  customSource?: CustomRuntimeSource;
  fetchImpl?: typeof fetch;
  onLog?: (line: string) => void;
}

export interface ResolvedRuntimeEnv {
  runtime: RuntimeVersionRecord;
  binDir: string;
  binaryPath: string;
  envPatch: { PATH: string };
}

export interface RuntimeManagerOptions {
  homeDir: string;
  runtimesRepo: RuntimesRepository;
  maxDownloadBytes?: number;
}

const DEFAULT_MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedHex) || !/^[0-9a-f]{64}$/i.test(actualHex)) {
    return false;
  }
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(actualHex.toLowerCase(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function defaultBinaryRelPath(runtimeName: SupportedRuntimeName): string {
  if (runtimeName === 'bun') return 'bun';
  if (runtimeName === 'deno') return 'deno';
  if (runtimeName === 'python') return 'bin/python3';
  return `bin/${runtimeName}`;
}

export class RuntimeManager {
  private readonly runtimesDir: string;
  private readonly tempDir: string;
  private readonly repo: RuntimesRepository;
  private readonly maxDownloadBytes: number;
  private readonly activeInstalls = new Map<string, Promise<RuntimeVersionRecord>>();

  constructor(options: RuntimeManagerOptions) {
    const paths = getPlatformPaths(options.homeDir);
    this.runtimesDir = paths.runtimes;
    this.tempDir = paths.temp;
    this.repo = options.runtimesRepo;
    this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    fs.mkdirSync(this.runtimesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.tempDir, { recursive: true, mode: 0o700 });
  }

  public getRuntimesDir(): string {
    return this.runtimesDir;
  }

  public listInstalled(): Array<RuntimeVersionRecord & { referencingApps: number }> {
    return this.repo.list().map((rt) => ({
      ...rt,
      referencingApps: this.repo.countReferencingApplications(rt.id),
    }));
  }

  public getHostPlatform(): Promise<HostPlatformInfo> {
    return detectHostPlatform();
  }

  public async installRuntime(request: InstallRuntimeRequest): Promise<RuntimeVersionRecord> {
    const version = assertValidRuntimeVersion(request.version);
    const host = await detectHostPlatform();
    const arch = request.arch ?? normalizeTargetArch(host.arch);
    const lockKey = `${request.runtimeName}@${version}:${arch}`;

    // Serialize concurrent installs for the exact same runtime tuple.
    const existingPromise = this.activeInstalls.get(lockKey);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = this.doInstall(request, version, arch, host).finally(() => {
      this.activeInstalls.delete(lockKey);
    });
    this.activeInstalls.set(lockKey, promise);
    return promise;
  }

  private async doInstall(
    request: InstallRuntimeRequest,
    version: string,
    arch: string,
    host: HostPlatformInfo,
  ): Promise<RuntimeVersionRecord> {
    const runtimeRoot = assertPathWithinBase(
      this.runtimesDir,
      path.join(this.runtimesDir, request.runtimeName),
    );
    const installPath = assertPathWithinBase(
      this.runtimesDir,
      path.join(runtimeRoot, `${version}-${arch}`),
    );

    const existing = this.repo.findBySpec(request.runtimeName, version, arch);
    if (existing) {
      if (existing.status === 'ready' && fs.existsSync(existing.installPath)) {
        return existing;
      }
      if (this.repo.countReferencingApplications(existing.id) > 0) {
        throw new ConflictError(
          `Cannot overwrite runtime '${request.runtimeName}@${version}' while applications reference it.`,
        );
      }
    }

    const custom = request.customSource;
    const plan = custom
      ? {
          runtimeName: request.runtimeName,
          version,
          arch,
          filename: path.basename(custom.archivePath ?? custom.archiveUrl ?? 'runtime.archive'),
          archiveUrl: custom.archiveUrl ?? '',
          archiveFormat: custom.archiveFormat,
          stripComponents: custom.stripComponents ?? 0,
          binaryRelPath: custom.binaryRelPath,
          binDirRelPath: custom.binDirRelPath ?? path.dirname(custom.binaryRelPath),
          smokeTestArgs: custom.smokeTestArgs ?? ['--version'],
          glibcMin: custom.glibcMin ?? null,
          resolveExpectedSha256: async () => {
            if (!/^[0-9a-f]{64}$/i.test(custom.expectedSha256)) {
              throw new RuntimeError('Expected SHA-256 checksum must be a 64-character hex string.');
            }
            return custom.expectedSha256.toLowerCase();
          },
        }
      : getRuntimeAdapter(request.runtimeName).planDownload(version, host.os, arch);

    // Check glibc compatibility BEFORE downloading anything.
    const compat = isGlibcCompatible(host, plan.glibcMin);
    if (!compat.compatible) {
      throw new RuntimeError(compat.reason ?? 'Runtime is incompatible with host libc.', {
        statusCode: 400,
        details: {
          runtimeName: request.runtimeName,
          version,
          hostLibc: host.libc,
          hostGlibcVersion: host.glibcVersion,
          requiredGlibc: plan.glibcMin,
        },
      });
    }

    const maxBytes = request.maxDownloadBytes ?? this.maxDownloadBytes;
    const timeoutMs = request.timeoutMs ?? 120_000;
    const fetchImpl = request.fetchImpl;

    const record = existing
      ? this.repo.updateStatus(existing.id, 'installing', {
          installPath,
          glibcMin: plan.glibcMin,
        })
      : this.repo.create({
          runtimeName: request.runtimeName,
          version,
          arch,
          glibcMin: plan.glibcMin,
          installPath,
          status: 'installing',
        });

    fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
    const workDir = fs.mkdtempSync(path.join(this.tempDir, 'md-rt-'));
    fs.chmodSync(workDir, 0o700);
    const stagingDir = path.join(workDir, 'extracted');

    try {
      request.onLog?.(`Resolving SHA-256 checksum for ${plan.runtimeName}@${version} (${arch})`);
      const expectedSha256 = await plan.resolveExpectedSha256(async (url) => {
        const res = await safeFetch(url, {
          allowedProtocols: ['https:'],
          maxResponseBytes: 2 * 1024 * 1024,
          timeoutMs: 30_000,
          ...(fetchImpl ? { fetchImpl } : {}),
        });
        if (res.status < 200 || res.status >= 300) {
          throw new RuntimeError(
            `Failed to fetch checksum metadata for ${plan.runtimeName}@${version} (HTTP ${res.status}).`,
            { statusCode: 502 },
          );
        }
        return res.body.toString('utf8');
      });

      let archivePath: string;
      if (custom?.archivePath) {
        archivePath = custom.archivePath;
      } else {
        request.onLog?.(`Downloading ${plan.filename}`);
        const downloadRes = await safeFetch(plan.archiveUrl, {
          allowedProtocols: ['https:'],
          maxResponseBytes: maxBytes,
          timeoutMs,
          ...(fetchImpl ? { fetchImpl } : {}),
        });
        if (downloadRes.status < 200 || downloadRes.status >= 300) {
          throw new RuntimeError(
            `Failed to download runtime archive '${plan.filename}' (HTTP ${downloadRes.status}).`,
            { statusCode: 502 },
          );
        }
        archivePath = path.join(workDir, plan.filename);
        fs.writeFileSync(archivePath, downloadRes.body, { mode: 0o600 });
      }

      // Verify SHA-256 BEFORE extracting a single byte.
      const actualSha256 = sha256File(archivePath);
      if (!timingSafeHexEqual(expectedSha256, actualSha256)) {
        throw new RuntimeError(
          `SHA-256 checksum mismatch for '${plan.filename}'. Corrupted or tampered archive rejected.`,
          {
            statusCode: 400,
            details: { expectedSha256, actualSha256 },
          },
        );
      }

      request.onLog?.(`Extracting verified archive for ${plan.runtimeName}@${version}`);
      await extractArchiveSafely(archivePath, stagingDir, workDir, {
        format: plan.archiveFormat,
        stripComponents: plan.stripComponents,
        symlinkPolicy: 'contained_only',
        maxTotalBytes: maxBytes * 4,
      });

      const binaryPath = assertPathWithinBase(
        stagingDir,
        path.join(stagingDir, plan.binaryRelPath),
      );
      if (!fs.existsSync(binaryPath)) {
        throw new RuntimeError(
          `Runtime binary '${plan.binaryRelPath}' was not found inside the extracted archive.`,
        );
      }

      // Real execution smoke test to detect glibc / dynamic linker / arch incompatibilities.
      request.onLog?.(`Verifying executable compatibility for ${plan.runtimeName}@${version}`);
      const smoke = await runSafeCommand({
        command: binaryPath,
        args: plan.smokeTestArgs,
        timeoutMs: 10_000,
      });
      if (smoke.exitCode !== 0 || smoke.timedOut) {
        const combined = `${smoke.stderr}\n${smoke.stdout}`.trim();
        const reason = /GLIBC_|not found|Exec format error|cannot execute/i.test(combined)
          ? `Binary incompatible with this host: ${combined.split('\n')[0]}`
          : `Runtime smoke test failed (exit ${smoke.exitCode}): ${combined.split('\n')[0] ?? 'unknown error'}`;
        this.repo.updateStatus(record.id, 'broken', { sha256: actualSha256 });
        throw new RuntimeError(reason, { statusCode: 400 });
      }

      // Atomic swap into final install path.
      const backupDir = `${installPath}.prev-${process.pid}-${Date.now()}`;
      let movedPrev = false;
      try {
        if (fs.existsSync(installPath)) {
          fs.renameSync(installPath, backupDir);
          movedPrev = true;
        }
        fs.renameSync(stagingDir, installPath);
        if (movedPrev) {
          fs.rmSync(backupDir, { recursive: true, force: true });
        }
      } catch (swapErr) {
        if (movedPrev && fs.existsSync(backupDir) && !fs.existsSync(installPath)) {
          try {
            fs.renameSync(backupDir, installPath);
          } catch {
            // Keep backup for recovery.
          }
        }
        throw new RuntimeError('Failed to finalize runtime installation directory.', {
          statusCode: 500,
          cause: swapErr,
        });
      }

      return this.repo.updateStatus(record.id, 'ready', {
        sha256: actualSha256,
        installPath,
        glibcMin: plan.glibcMin,
      });
    } catch (err) {
      const current = this.repo.findById(record.id);
      if (current && current.status === 'installing') {
        this.repo.updateStatus(record.id, 'broken');
      }
      throw err;
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  public resolveRuntimeEnv(runtimeId: string, basePathEnv?: string): ResolvedRuntimeEnv {
    const rt = this.repo.findById(runtimeId);
    if (!rt) {
      throw new NotFoundError('Runtime', runtimeId);
    }
    if (rt.status !== 'ready') {
      throw new RuntimeError(`Runtime '${rt.runtimeName}@${rt.version}' is not ready (status: ${rt.status}).`, {
        statusCode: 409,
      });
    }

    const safeInstallPath = assertPathWithinBase(this.runtimesDir, rt.installPath);
    const binRel = defaultBinaryRelPath(rt.runtimeName as SupportedRuntimeName);
    const binaryPath = assertPathWithinBase(safeInstallPath, path.join(safeInstallPath, binRel));
    if (!fs.existsSync(binaryPath)) {
      throw new RuntimeError(
        `Installed runtime binary for '${rt.runtimeName}@${rt.version}' is missing on disk.`,
        { statusCode: 500 },
      );
    }
    const binDir = path.dirname(binaryPath);
    const existingPath = basePathEnv ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    return {
      runtime: rt,
      binDir,
      binaryPath,
      envPatch: {
        PATH: `${binDir}${path.delimiter}${existingPath}`,
      },
    };
  }

  public verifyRuntimeIntegrity(runtimeId: string): {
    ok: boolean;
    runtime: RuntimeVersionRecord;
    reason?: string;
  } {
    const rt = this.repo.findById(runtimeId);
    if (!rt) throw new NotFoundError('Runtime', runtimeId);
    try {
      this.resolveRuntimeEnv(runtimeId);
      return { ok: true, runtime: rt };
    } catch (err) {
      return {
        ok: false,
        runtime: rt,
        reason: err instanceof Error ? err.message : 'Runtime integrity verification failed.',
      };
    }
  }

  public removeRuntime(runtimeId: string): void {
    const rt = this.repo.findById(runtimeId);
    if (!rt) {
      throw new NotFoundError('Runtime', runtimeId);
    }

    const refs = this.repo.countReferencingApplications(rt.id);
    if (refs > 0) {
      throw new ConflictError(
        `Cannot remove runtime '${rt.runtimeName}@${rt.version}' because ${refs} application(s) reference it.`,
        { referencingApps: refs },
      );
    }

    this.repo.updateStatus(rt.id, 'removing');
    const safePath = assertPathWithinBase(this.runtimesDir, rt.installPath);
    if (fs.existsSync(safePath)) {
      fs.rmSync(safePath, { recursive: true, force: true });
    }
    this.repo.delete(rt.id);
  }
}
