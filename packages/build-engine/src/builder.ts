import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeManager } from '@meowdeploy/runtime-manager';
import {
  assertPathWithinBase,
  BuildError,
  getPlatformPaths,
  runSafeCommand,
} from '@meowdeploy/shared';
import {
  BuildCacheManager,
  computeBuildCacheKey,
  copyDirectorySafely,
} from './build-cache.js';
import { resolveCommandSpec, resolveContainedDir } from './command-policy.js';
import {
  detectApplication,
  type DetectionResult,
} from './detector.js';

export interface BuildRequest {
  appId: string;
  releaseId: string;
  sourceDir: string;
  allowedSourceBase: string;
  releaseDir: string;
  allowedReleaseBase: string;
  /** Optional path to the app's live `current` symlink; engine refuses to build into it. */
  currentSymlinkPath?: string;
  commitSha?: string | null;
  appType?: 'static' | 'server' | 'worker';
  rootDirectory?: string | null;
  installCommand?: readonly string[] | string | null;
  buildCommand?: readonly string[] | string | null;
  startCommand?: readonly string[] | string | null;
  outputDirectory?: string | null;
  runtimeId?: string | null;
  /** Build-scoped env vars ONLY (never pass production runtime secrets here). */
  buildEnv?: Readonly<Record<string, string>>;
  /**
   * Optional list of runtime secret values used strictly for log redaction.
   * These are NEVER injected into build child processes.
   */
  runtimeSecretValuesForRedaction?: readonly string[];
  /** Keys from runtime scope that must be stripped if accidentally present in buildEnv. */
  forbiddenRuntimeEnvKeys?: readonly string[];
  useCache?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onLog?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}

export interface BuildResult {
  success: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  outputTruncated: boolean;
  durationMs: number;
  cacheHit: boolean;
  cacheKey: string | null;
  detected: DetectionResult;
  releaseDir: string;
  outputPath: string;
  startCommand: string[] | string | null;
  warnings: string[];
  errorMessage: string | null;
}

export interface BuildEngineOptions {
  homeDir: string;
  runtimeManager?: RuntimeManager;
  cacheManager?: BuildCacheManager;
}

export const RELEASE_MANIFEST_FILENAME = '.meowdeploy-release.json';

function readLockfileBytes(workDir: string, lockfileName: string | null): Buffer | null {
  if (!lockfileName) return null;
  try {
    const full = assertPathWithinBase(workDir, path.join(workDir, lockfileName));
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
      return null;
    }
    return fs.readFileSync(full);
  } catch {
    return null;
  }
}

export class BuildEngine {
  private readonly homeDir: string;
  private readonly cacheDir: string;
  private readonly runtimeManager: RuntimeManager | undefined;
  private readonly cacheManager: BuildCacheManager;

  constructor(options: BuildEngineOptions) {
    this.homeDir = options.homeDir;
    this.cacheDir = getPlatformPaths(options.homeDir).buildCache;
    this.runtimeManager = options.runtimeManager;
    this.cacheManager = options.cacheManager ?? new BuildCacheManager(options.homeDir);
  }

  public getCacheManager(): BuildCacheManager {
    return this.cacheManager;
  }

  public async build(request: BuildRequest): Promise<BuildResult> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    const safeSourceDir = assertPathWithinBase(request.allowedSourceBase, request.sourceDir);
    const safeReleaseDir = assertPathWithinBase(request.allowedReleaseBase, request.releaseDir);

    // Refuse to build directly into the currently running production release.
    if (request.currentSymlinkPath && fs.existsSync(request.currentSymlinkPath)) {
      try {
        const liveTarget = fs.realpathSync(request.currentSymlinkPath);
        if (
          path.resolve(safeReleaseDir) === liveTarget ||
          safeReleaseDir.startsWith(`${liveTarget}${path.sep}`)
        ) {
          throw new BuildError('Refusing to build directly into the live production release directory.');
        }
      } catch (err) {
        if (err instanceof BuildError) throw err;
      }
    }

    const workDir = resolveContainedDir(safeSourceDir, request.rootDirectory, 'rootDirectory');

    // Resolve optional pinned managed runtime first.
    let managedRuntimeEnv: { PATH: string; version: string; runtimeName: string } | null = null;
    if (request.runtimeId) {
      if (!this.runtimeManager) {
        throw new BuildError('Pinned runtimeId requested, but RuntimeManager is not configured.', {
          statusCode: 501,
        });
      }
      const resolved = this.runtimeManager.resolveRuntimeEnv(request.runtimeId);
      managedRuntimeEnv = {
        PATH: resolved.envPatch.PATH,
        version: resolved.runtime.version,
        runtimeName: resolved.runtime.runtimeName,
      };
    }

    const detected = await detectApplication(safeSourceDir, {
      ...(request.rootDirectory ? { rootDirectory: request.rootDirectory } : {}),
      ...(managedRuntimeEnv ? { managedRuntimeName: managedRuntimeEnv.runtimeName } : {}),
    });
    warnings.push(...detected.warnings);

    const installSpec =
      request.installCommand !== undefined ? request.installCommand : detected.installCommand;
    const buildSpec =
      request.buildCommand !== undefined ? request.buildCommand : detected.buildCommand;
    const rawStartCommand =
      request.startCommand !== undefined ? request.startCommand : detected.startCommand;
    const startCommand: string[] | string | null = Array.isArray(rawStartCommand)
      ? [...rawStartCommand]
      : (rawStartCommand as string | null);
    const outputRel =
      request.outputDirectory !== undefined ? request.outputDirectory : detected.outputDirectory;

    const timeoutMs = request.timeoutMs ?? 15 * 60 * 1000;
    const maxOutputBytes = request.maxOutputBytes ?? 10 * 1024 * 1024;
    const useCache = request.useCache ?? true;

    const log = (stream: 'stdout' | 'stderr' | 'system', line: string) => {
      request.onLog?.(stream, line);
    };

    // Build strictly isolated environment containing ONLY build-scoped vars.
    const extraSecrets: string[] = [
      ...(request.runtimeSecretValuesForRedaction ?? []),
    ];
    const forbiddenKeys = new Set(request.forbiddenRuntimeEnvKeys ?? []);
    const isolatedEnv: Record<string, string> = {};

    if (managedRuntimeEnv) {
      isolatedEnv.PATH = managedRuntimeEnv.PATH;
    }

    if (request.buildEnv) {
      for (const [key, value] of Object.entries(request.buildEnv)) {
        if (forbiddenKeys.has(key)) {
          warnings.push(`Blocked runtime-scoped variable '${key}' from entering build environment.`);
          continue;
        }
        isolatedEnv[key] = value;
        if (value.length >= 6) {
          extraSecrets.push(value);
        }
      }
    }

    // Point package manager caches into isolated platform build-cache directory.
    const pmCacheRoot = path.join(this.cacheDir, '.pm-caches');
    fs.mkdirSync(pmCacheRoot, { recursive: true, mode: 0o700 });
    isolatedEnv.npm_config_cache = path.join(pmCacheRoot, 'npm');
    isolatedEnv.PIP_CACHE_DIR = path.join(pmCacheRoot, 'pip');
    isolatedEnv.GOMODCACHE = path.join(pmCacheRoot, 'gomod');
    isolatedEnv.CARGO_HOME = path.join(pmCacheRoot, 'cargo');

    // Compute deterministic cache key when caching is enabled.
    const lockfileBytes = readLockfileBytes(workDir, detected.lockfile);
    const cacheKey =
      useCache && detected.runtime === 'node'
        ? computeBuildCacheKey({
            lockfileName: detected.lockfile,
            lockfileContent: lockfileBytes,
            runtimeName: managedRuntimeEnv?.runtimeName ?? detected.runtime,
            runtimeVersion: managedRuntimeEnv?.version ?? detected.compatibility.detectedVersion,
            packageManager: detected.packageManager,
            rootDirectory: detected.rootDirectory,
            installCommand: installSpec,
            buildCommand: buildSpec,
            outputDirectory: outputRel,
          })
        : null;

    let cacheHit = false;
    const nodeModulesDir = path.join(workDir, 'node_modules');
    if (cacheKey && !fs.existsSync(nodeModulesDir)) {
      cacheHit = await this.cacheManager.get(cacheKey, nodeModulesDir, safeSourceDir);
      if (cacheHit) {
        log('system', `Restored dependency cache (${cacheKey})`);
      }
    }

    const executeStep = async (
      spec: readonly string[] | string,
      label: string,
    ): Promise<BuildResult | null> => {
      const resolved = resolveCommandSpec(spec, label);
      if (resolved.trustedProjectCode) {
        log('system', `Executing explicit project ${label} script (trusted project code)`);
      } else {
        log('system', `Running ${label}: ${resolved.displayCommand}`);
      }

      const remainingTimeout = Math.max(1_000, timeoutMs - (Date.now() - startedAt));
      const res = await runSafeCommand({
        command: resolved.command,
        args: resolved.args,
        cwd: workDir,
        allowedCwdBase: safeSourceDir,
        env: isolatedEnv,
        blockedEnvKeys: [...forbiddenKeys],
        extraSecrets,
        timeoutMs: remainingTimeout,
        maxOutputBytes,
        ...(request.signal ? { signal: request.signal } : {}),
        onStdoutLine: (line) => log('stdout', line),
        onStderrLine: (line) => log('stderr', line),
      });

      if (res.cancelled || res.timedOut || res.outputTruncated || res.exitCode !== 0) {
        const errorMessage = res.cancelled
          ? `${label} was cancelled.`
          : res.timedOut
            ? `${label} timed out after ${timeoutMs}ms.`
            : res.outputTruncated
              ? `${label} exceeded maximum output limit (${maxOutputBytes} bytes).`
              : `${label} failed with exit code ${res.exitCode}.`;
        return {
          success: false,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          cancelled: res.cancelled,
          outputTruncated: res.outputTruncated,
          durationMs: Date.now() - startedAt,
          cacheHit,
          cacheKey,
          detected,
          releaseDir: safeReleaseDir,
          outputPath: safeReleaseDir,
          startCommand,
          warnings,
          errorMessage,
        };
      }
      return null;
    };

    // Execute install step (skip only if caller explicitly set installCommand: null)
    if (installSpec && !cacheHit) {
      const fail = await executeStep(installSpec, 'install');
      if (fail) return fail;
    }

    // Execute build step
    if (buildSpec) {
      const fail = await executeStep(buildSpec, 'build');
      if (fail) return fail;
    }

    // Save reusable dependency cache atomically only after build succeeds.
    if (cacheKey && !cacheHit && fs.existsSync(nodeModulesDir)) {
      try {
        await this.cacheManager.put(cacheKey, nodeModulesDir, safeSourceDir, {
          label: `${request.appId}:${detected.packageManager ?? 'deps'}`,
        });
        log('system', `Saved dependency cache (${cacheKey})`);
      } catch (err) {
        warnings.push(
          `Failed to save build cache: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
    }

    // Stage output cleanly into isolated release directory (honoring explicit appType over heuristic detection).
    const effectiveAppType = request.appType ?? detected.appType;
    const outputSourceDir =
      effectiveAppType === 'static' && outputRel
        ? resolveContainedDir(workDir, outputRel, 'outputDirectory')
        : workDir;

    if (!fs.existsSync(outputSourceDir)) {
      return {
        success: false,
        exitCode: null,
        timedOut: false,
        cancelled: false,
        outputTruncated: false,
        durationMs: Date.now() - startedAt,
        cacheHit,
        cacheKey,
        detected,
        releaseDir: safeReleaseDir,
        outputPath: safeReleaseDir,
        startCommand,
        warnings,
        errorMessage: `Expected build output directory '${outputRel ?? '.'}' was not produced.`,
      };
    }

    const releaseParent = path.dirname(safeReleaseDir);
    assertPathWithinBase(request.allowedReleaseBase, releaseParent);
    fs.mkdirSync(releaseParent, { recursive: true, mode: 0o700 });
    const stagingRelease = fs.mkdtempSync(path.join(releaseParent, '.md-rel-'));
    fs.chmodSync(stagingRelease, 0o700);

    try {
      copyDirectorySafely(outputSourceDir, stagingRelease, safeSourceDir);

      // Write platform-owned release manifest (always overwrites any repo file of the same name).
      const manifest = {
        platform: 'meowdeploy',
        homeDir: path.basename(this.homeDir),
        appId: request.appId,
        releaseId: request.releaseId,
        commitSha: request.commitSha ?? null,
        framework: detected.framework,
        appType: effectiveAppType,
        runtime: managedRuntimeEnv?.runtimeName ?? detected.runtime,
        runtimeVersion: managedRuntimeEnv?.version ?? detected.compatibility.detectedVersion,
        packageManager: detected.packageManager,
        outputDirectory: outputRel,
        startCommand,
        builtAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
      };
      fs.writeFileSync(
        path.join(stagingRelease, RELEASE_MANIFEST_FILENAME),
        JSON.stringify(manifest, null, 2),
        { mode: 0o600 },
      );

      if (fs.existsSync(safeReleaseDir)) {
        fs.rmSync(safeReleaseDir, { recursive: true, force: true });
      }
      fs.renameSync(stagingRelease, safeReleaseDir);
    } finally {
      if (fs.existsSync(stagingRelease)) {
        fs.rmSync(stagingRelease, { recursive: true, force: true });
      }
    }

    return {
      success: true,
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      outputTruncated: false,
      durationMs: Date.now() - startedAt,
      cacheHit,
      cacheKey,
      detected,
      releaseDir: safeReleaseDir,
      outputPath: safeReleaseDir,
      startCommand,
      warnings,
      errorMessage: null,
    };
  }
}
