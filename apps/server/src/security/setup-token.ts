import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateOpaqueToken } from '@meowdeploy/security';
import { getPlatformPaths, type PlatformConfig } from '@meowdeploy/shared';

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const cleaned = address.trim().toLowerCase();
  return (
    cleaned === '127.0.0.1' ||
    cleaned === '::1' ||
    cleaned === '::ffff:127.0.0.1' ||
    cleaned === 'localhost'
  );
}

export function isLoopbackBindHost(host: string): boolean {
  const cleaned = host.trim().toLowerCase();
  return (
    cleaned === '127.0.0.1' ||
    cleaned === '::1' ||
    cleaned === 'localhost' ||
    cleaned.startsWith('127.')
  );
}

export function getSetupTokenFilePath(homeDir: string): string {
  return path.join(getPlatformPaths(homeDir).config, 'setup-token');
}

function writePrivateTokenFile(filePath: string, token: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.setup-token.tmp-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, `${token}\n`, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

export function resolveOrCreateSetupToken(options: {
  config: PlatformConfig;
  isInitialized: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}): { setupToken: string | undefined; setupTokenFilePath: string | undefined } {
  const env = options.env ?? process.env;
  if (options.isInitialized) {
    return { setupToken: undefined, setupTokenFilePath: undefined };
  }

  const fromEnv = env.MEOWDEPLOY_SETUP_TOKEN?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return { setupToken: fromEnv, setupTokenFilePath: undefined };
  }

  if (isLoopbackBindHost(options.config.server.host)) {
    return { setupToken: undefined, setupTokenFilePath: undefined };
  }

  const filePath = getSetupTokenFilePath(options.config.homeDir);
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing.length > 0) {
      fs.chmodSync(filePath, 0o600);
      return { setupToken: existing, setupTokenFilePath: filePath };
    }
  }

  const generated = generateOpaqueToken(32);
  writePrivateTokenFile(filePath, generated);
  return { setupToken: generated, setupTokenFilePath: filePath };
}

export function removeSetupTokenFile(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Non-fatal cleanup error; setup is already complete in SQLite.
  }
}
