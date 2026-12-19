import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError, CliExitCode, PROJECT_LINK_FILENAME, ProjectLinkSchema, type ProjectLinkConfig } from './types.js';

export interface StoredProfile {
  url: string;
  token: string;
  userEmail?: string;
  userRole?: string;
  savedAt: string;
}

export interface CredentialsFile {
  version: 1;
  activeUrl?: string;
  profiles: Record<string, StoredProfile>;
}

export function getConfigDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME?.trim() || os.homedir(), '.config');
  return path.join(base, 'meowdeploy');
}

export function getCredentialsPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return path.join(getConfigDir(env), 'credentials.json');
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');
}

export function validateServerUrl(rawUrl: string, allowInsecureHttp = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CliError(`Invalid server URL '${rawUrl}'.`, {
      exitCode: CliExitCode.USAGE,
      code: 'INVALID_URL',
    });
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CliError(`Server URL protocol '${parsed.protocol}' is not supported. Use https:// (or http:// on loopback).`, {
      exitCode: CliExitCode.USAGE,
      code: 'INVALID_URL',
    });
  }

  if (parsed.username || parsed.password) {
    throw new CliError('Server URL must not contain embedded credentials.', {
      exitCode: CliExitCode.USAGE,
      code: 'INVALID_URL',
    });
  }

  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname) && !allowInsecureHttp) {
    throw new CliError(
      `Refusing plaintext HTTP connection to non-loopback host '${parsed.hostname}'. Use https:// or pass --allow-insecure-http explicitly.`,
      {
        exitCode: CliExitCode.USAGE,
        code: 'INSECURE_URL',
      },
    );
  }

  return parsed.origin;
}

export function loadCredentials(env: Readonly<Record<string, string | undefined>> = process.env): CredentialsFile {
  const filePath = getCredentialsPath(env);
  if (!fs.existsSync(filePath)) {
    return { version: 1, profiles: {} };
  }

  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CliError(`Credentials path '${filePath}' must be a regular file.`, {
      exitCode: CliExitCode.ERROR,
      code: 'INSECURE_CREDENTIALS_FILE',
    });
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new CliError(
      `Credentials file '${filePath}' has insecure permissions (${(stat.mode & 0o777).toString(8)}). Run 'chmod 600 ${filePath}'.`,
      {
        exitCode: CliExitCode.ERROR,
        code: 'INSECURE_CREDENTIALS_FILE',
      },
    );
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CredentialsFile>;
    if (parsed.version !== 1 || typeof parsed.profiles !== 'object' || parsed.profiles === null) {
      return { version: 1, profiles: {} };
    }
    return {
      version: 1,
      ...(typeof parsed.activeUrl === 'string' ? { activeUrl: parsed.activeUrl } : {}),
      profiles: parsed.profiles,
    };
  } catch {
    throw new CliError(`Credentials file '${filePath}' is corrupted or unreadable JSON.`, {
      exitCode: CliExitCode.ERROR,
      code: 'INVALID_CREDENTIALS_FILE',
    });
  }
}

export function saveCredentials(
  creds: CredentialsFile,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const dir = getConfigDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const filePath = path.join(dir, 'credentials.json');
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    return filePath;
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Non-fatal temp cleanup.
      }
    }
  }
}

export function loadProjectLink(cwd: string): ProjectLinkConfig | null {
  const linkPath = path.join(cwd, PROJECT_LINK_FILENAME);
  if (!fs.existsSync(linkPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(linkPath, 'utf8')) as unknown;
    const res = ProjectLinkSchema.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

export function saveProjectLink(cwd: string, config: ProjectLinkConfig): string {
  const validated = ProjectLinkSchema.parse(config);
  const linkPath = path.join(cwd, PROJECT_LINK_FILENAME);
  fs.writeFileSync(linkPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o644 });
  return linkPath;
}
