import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathWithinBase,
  GitError,
  redactString,
  runSafeCommand,
} from '@meowdeploy/shared';
import { withTempAskpass, type GitCredentialInput } from './askpass.js';
import {
  validateCommitSha,
  validateGitRef,
  validateGitRemoteUrl,
  type GitProviderName,
  type ValidateGitUrlOptions,
} from './url-validation.js';

export interface GitAvailability {
  available: boolean;
  version: string | null;
  error?: string;
}

export interface GitCommitMetadata {
  commitSha: string;
  branch: string | null;
  commitMessage: string | null;
  authorName: string | null;
  authorEmail: string | null;
  commitTimestamp: string | null;
}

export interface FetchRepositoryOptions extends ValidateGitUrlOptions {
  remoteUrl: string;
  targetDir: string;
  allowedBaseDir: string;
  branch?: string;
  commitSha?: string;
  credential?: GitCredentialInput;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  shallow?: boolean;
  tempBaseDir?: string;
  onLog?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}

export interface VerifyRemoteOptions extends ValidateGitUrlOptions {
  remoteUrl: string;
  credential?: GitCredentialInput;
  timeoutMs?: number;
  signal?: AbortSignal;
  tempBaseDir?: string;
}

export interface RemoteVerificationResult {
  accessible: boolean;
  provider: GitProviderName;
  branches: string[];
  defaultRef: string | null;
}

export interface GitProviderAdapter {
  readonly provider: GitProviderName;
  normalizeUrl(rawUrl: string): string;
  verifyAccess(options: VerifyRemoteOptions): Promise<RemoteVerificationResult>;
  fetchSource(options: FetchRepositoryOptions): Promise<GitCommitMetadata>;
}

function buildHardenedGitFlags(allowInsecureHttp: boolean): string[] {
  return [
    '-c',
    'protocol.allow=user',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'protocol.file.allow=never',
    '-c',
    'protocol.https.allow=always',
    '-c',
    `protocol.http.allow=${allowInsecureHttp ? 'always' : 'never'}`,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'submodule.recurse=false',
    '-c',
    'http.followRedirects=initial',
    '-c',
    'advice.detachedHead=false',
  ];
}

export async function checkGitAvailability(): Promise<GitAvailability> {
  try {
    const res = await runSafeCommand({
      command: 'git',
      args: ['--version'],
      timeoutMs: 5_000,
    });
    if (res.exitCode !== 0) {
      return {
        available: false,
        version: null,
        error: res.stderr.trim() || `git exited with code ${res.exitCode}`,
      };
    }
    const match = /git version\s+([0-9][^\s]*)/i.exec(res.stdout);
    return {
      available: true,
      version: match?.[1] ?? res.stdout.trim(),
    };
  } catch (err) {
    return {
      available: false,
      version: null,
      error: err instanceof Error ? err.message : 'git executable not found',
    };
  }
}

export async function verifyRemoteAccess(
  options: VerifyRemoteOptions,
): Promise<RemoteVerificationResult> {
  const parsed = await validateGitRemoteUrl(options.remoteUrl, options);
  const flags = buildHardenedGitFlags(Boolean(options.allowInsecureHttp));

  return withTempAskpass(
    options.credential,
    async (askpass) => {
      const res = await runSafeCommand({
        command: 'git',
        args: [...flags, 'ls-remote', '--symref', '--heads', '--', parsed.normalizedUrl],
        env: askpass.env,
        extraSecrets: askpass.extraSecrets,
        timeoutMs: options.timeoutMs ?? 30_000,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      if (res.cancelled) {
        throw new GitError('Git remote verification was cancelled.', { statusCode: 499 });
      }
      if (res.timedOut) {
        throw new GitError('Git remote verification timed out.', { statusCode: 504 });
      }
      if (res.exitCode !== 0) {
        throw new GitError('Unable to access the remote Git repository.', {
          statusCode: 502,
          internalMessage: redactString(res.stderr.trim(), askpass.extraSecrets),
        });
      }

      const branches: string[] = [];
      let defaultRef: string | null = null;
      for (const line of res.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const symMatch = /^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/.exec(trimmed);
        if (symMatch?.[1]) {
          defaultRef = symMatch[1];
          continue;
        }
        const headMatch = /^[0-9a-f]{40,64}\s+refs\/heads\/([^\s]+)$/i.exec(trimmed);
        if (headMatch?.[1]) {
          branches.push(headMatch[1]);
        }
      }

      return {
        accessible: true,
        provider: parsed.provider,
        branches,
        defaultRef,
      };
    },
    options.tempBaseDir,
  );
}

/**
 * Fetches an exact Git branch or commit SHA into `targetDir` using an isolated
 * staging directory, hardened protocol/hook settings, and ephemeral askpass helper.
 * Existing contents of `targetDir` are only replaced once fetch + checkout succeed.
 */
export async function fetchRepositorySource(
  options: FetchRepositoryOptions,
): Promise<GitCommitMetadata> {
  const parsed = await validateGitRemoteUrl(options.remoteUrl, options);
  const safeTargetDir = assertPathWithinBase(options.allowedBaseDir, options.targetDir);
  const branch = options.branch ? validateGitRef(options.branch) : undefined;
  const commitSha = options.commitSha ? validateCommitSha(options.commitSha) : undefined;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const maxOutputBytes = options.maxOutputBytes ?? 5 * 1024 * 1024;
  const shallow = options.shallow ?? true;
  const flags = buildHardenedGitFlags(Boolean(options.allowInsecureHttp));

  const parentDir = path.dirname(safeTargetDir);
  assertPathWithinBase(options.allowedBaseDir, parentDir);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const stagingDir = fs.mkdtempSync(path.join(parentDir, '.md-fetch-'));
  fs.chmodSync(stagingDir, 0o700);
  const backupDir = `${safeTargetDir}.prev-${process.pid}-${Date.now()}`;

  const log = (stream: 'stdout' | 'stderr' | 'system', line: string, extraSecrets: string[]) => {
    options.onLog?.(stream, redactString(line, extraSecrets));
  };

  try {
    return await withTempAskpass(
      options.credential,
      async (askpass) => {
        const execGit = async (args: string[], label: string) => {
          const res = await runSafeCommand({
            command: 'git',
            args: [...flags, ...args],
            cwd: stagingDir,
            allowedCwdBase: options.allowedBaseDir,
            env: askpass.env,
            extraSecrets: askpass.extraSecrets,
            timeoutMs,
            maxOutputBytes,
            ...(options.signal ? { signal: options.signal } : {}),
            onStdoutLine: (line) => log('stdout', line, askpass.extraSecrets),
            onStderrLine: (line) => log('stderr', line, askpass.extraSecrets),
          });
          if (res.cancelled) {
            throw new GitError(`Git ${label} was cancelled.`, { statusCode: 499 });
          }
          if (res.timedOut) {
            throw new GitError(`Git ${label} timed out.`, { statusCode: 504 });
          }
          if (res.outputTruncated) {
            throw new GitError(`Git ${label} exceeded maximum output limit.`, { statusCode: 502 });
          }
          return res;
        };

        log('system', `Initializing repository fetch from ${parsed.normalizedUrl}`, askpass.extraSecrets);

        const initRes = await execGit(['init', '--quiet'], 'init');
        if (initRes.exitCode !== 0) {
          throw new GitError('Failed to initialize staging Git directory.', {
            statusCode: 500,
            internalMessage: initRes.stderr.trim(),
          });
        }

        const remoteRes = await execGit(
          ['remote', 'add', 'origin', '--', parsed.normalizedUrl],
          'remote add',
        );
        if (remoteRes.exitCode !== 0) {
          throw new GitError('Failed to configure Git remote URL.', {
            statusCode: 500,
            internalMessage: remoteRes.stderr.trim(),
          });
        }

        const targetRef = commitSha ?? (branch ? `refs/heads/${branch}` : 'HEAD');
        const fetchArgs = ['fetch', '--no-tags', '--no-recurse-submodules'];
        if (shallow) {
          fetchArgs.push('--depth=1');
        }
        fetchArgs.push('origin', '--', targetRef);

        let fetchRes = await execGit(fetchArgs, 'fetch');

        // Some Git servers disallow fetching raw commit SHAs with --depth=1.
        if (fetchRes.exitCode !== 0 && shallow && commitSha) {
          log('system', 'Shallow commit fetch rejected by remote; retrying full fetch for exact commit.', askpass.extraSecrets);
          const fallbackArgs = ['fetch', '--no-tags', '--no-recurse-submodules', 'origin'];
          if (branch) {
            fallbackArgs.push('--', `refs/heads/${branch}`);
          }
          fetchRes = await execGit(fallbackArgs, 'fetch');
        }

        if (fetchRes.exitCode !== 0) {
          throw new GitError('Failed to fetch repository source from remote.', {
            statusCode: 502,
            internalMessage: redactString(fetchRes.stderr.trim(), askpass.extraSecrets),
          });
        }

        const checkoutTarget = commitSha ?? 'FETCH_HEAD';
        const checkoutRes = await execGit(
          ['checkout', '--detach', '--force', checkoutTarget],
          'checkout',
        );
        if (checkoutRes.exitCode !== 0) {
          throw new GitError('Failed to checkout the requested commit or branch.', {
            statusCode: 502,
            internalMessage: redactString(checkoutRes.stderr.trim(), askpass.extraSecrets),
          });
        }

        const metaRes = await execGit(
          ['log', '-1', '--format=%H%x1f%s%x1f%an%x1f%ae%x1f%aI'],
          'log',
        );
        if (metaRes.exitCode !== 0) {
          throw new GitError('Failed to read commit metadata after checkout.', {
            statusCode: 500,
            internalMessage: metaRes.stderr.trim(),
          });
        }

        const parts = metaRes.stdout.trim().split('\x1f');
        const resolvedSha = parts[0]?.trim() ?? '';
        if (!/^[0-9a-f]{40,64}$/i.test(resolvedSha)) {
          throw new GitError('Resolved commit SHA was invalid.', { statusCode: 500 });
        }

        // Swap staging directory into targetDir without losing previous contents on error.
        let movedPrev = false;
        try {
          if (fs.existsSync(safeTargetDir)) {
            fs.renameSync(safeTargetDir, backupDir);
            movedPrev = true;
          }
          fs.renameSync(stagingDir, safeTargetDir);
          if (movedPrev) {
            fs.rmSync(backupDir, { recursive: true, force: true });
          }
        } catch (swapErr) {
          if (movedPrev && fs.existsSync(backupDir) && !fs.existsSync(safeTargetDir)) {
            try {
              fs.renameSync(backupDir, safeTargetDir);
            } catch {
              // Keep backupDir intact for recovery.
            }
          }
          throw new GitError('Failed to promote fetched source directory.', {
            statusCode: 500,
            cause: swapErr,
          });
        }

        return {
          commitSha: resolvedSha,
          branch: branch ?? null,
          commitMessage: parts[1]?.trim() || null,
          authorName: parts[2]?.trim() || null,
          authorEmail: parts[3]?.trim() || null,
          commitTimestamp: parts[4]?.trim() || null,
        };
      },
      options.tempBaseDir,
    );
  } finally {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

class BaseGitProviderAdapter implements GitProviderAdapter {
  constructor(public readonly provider: GitProviderName) {}

  public normalizeUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  }

  public verifyAccess(options: VerifyRemoteOptions): Promise<RemoteVerificationResult> {
    return verifyRemoteAccess(options);
  }

  public fetchSource(options: FetchRepositoryOptions): Promise<GitCommitMetadata> {
    return fetchRepositorySource(options);
  }
}

export function createGitProviderAdapter(provider: GitProviderName): GitProviderAdapter {
  return new BaseGitProviderAdapter(provider);
}
