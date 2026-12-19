import { validateOutboundUrl, type DnsResolverFn } from '@meowdeploy/security';
import { GitError } from '@meowdeploy/shared';

export type GitProviderName = 'github' | 'gitlab' | 'bitbucket' | 'generic';

export interface ParsedGitRemote {
  provider: GitProviderName;
  owner: string | null;
  name: string | null;
  normalizedUrl: string;
  url: URL;
}

export interface ValidateGitUrlOptions {
  /** Allow plain http:// remotes (strictly for internal/local testing). Default: false. */
  allowInsecureHttp?: boolean;
  /** Skip private/loopback IP SSRF check (strictly for internal/local testing). Default: false. */
  allowPrivateHosts?: boolean;
  /** Custom DNS resolver for deterministic testing. */
  dnsResolver?: DnsResolverFn;
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new GitError('Git ref must not be empty.');
  }
  if (trimmed.length > 256) {
    throw new GitError('Git ref exceeds maximum length of 256 characters.');
  }
  if (trimmed.startsWith('-')) {
    throw new GitError('Git ref must not start with "-".');
  }
  if (trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('//')) {
    throw new GitError('Git ref contains invalid slash placement.');
  }
  if (trimmed.endsWith('.') || trimmed.endsWith('.lock') || trimmed.includes('.lock/')) {
    throw new GitError('Git ref contains invalid ".lock" or trailing dot sequence.');
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed === '@' ||
    /[\x00-\x1f\x7f\s~^:?*[\\]/.test(trimmed)
  ) {
    throw new GitError('Git ref contains forbidden characters.');
  }
  return trimmed;
}

export function validateCommitSha(sha: string): string {
  const trimmed = sha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(trimmed)) {
    throw new GitError('Commit SHA must be a 7-to-64 character hexadecimal string.');
  }
  return trimmed;
}

export function parseProviderFromUrl(rawUrl: string): {
  provider: GitProviderName;
  owner: string | null;
  name: string | null;
  normalizedUrl: string;
} {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GitError('Git remote URL could not be parsed.');
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);

  let provider: GitProviderName = 'generic';
  if (host === 'github.com' || host.endsWith('.github.com')) {
    provider = 'github';
  } else if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) {
    provider = 'gitlab';
  } else if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org')) {
    provider = 'bitbucket';
  }

  const name = segments.length >= 1 ? segments[segments.length - 1]! : null;
  const owner =
    segments.length >= 2 ? segments.slice(0, segments.length - 1).join('/') : null;

  return {
    provider,
    owner,
    name,
    normalizedUrl: `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
  };
}

export async function validateGitRemoteUrl(
  rawUrl: string,
  options: ValidateGitUrlOptions = {},
): Promise<ParsedGitRemote> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw new GitError('Git remote URL is invalid or contains control characters.');
  }
  if (trimmed.startsWith('-')) {
    throw new GitError('Git remote URL must not start with "-".');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new GitError('Git remote URL could not be parsed.');
  }

  const allowedProtocols: ('http:' | 'https:')[] = options.allowInsecureHttp
    ? ['https:', 'http:']
    : ['https:'];

  if (!allowedProtocols.includes(parsed.protocol as 'http:' | 'https:')) {
    throw new GitError(
      `Git remote protocol '${parsed.protocol}' is not allowed. Use HTTPS.`,
      { internalMessage: `Blocked git protocol ${parsed.protocol}` },
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new GitError(
      'Embedding credentials in Git remote URLs is not allowed. Store them as a Git credential instead.',
    );
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    throw new GitError('Git remote URL must not contain query parameters or fragments.');
  }

  if (!options.allowPrivateHosts) {
    await validateOutboundUrl(parsed.toString(), {
      allowedProtocols,
      allowCredentials: false,
      ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
    });
  }

  const meta = parseProviderFromUrl(parsed.toString());
  return {
    ...meta,
    url: parsed,
  };
}
