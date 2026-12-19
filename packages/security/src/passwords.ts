import crypto from 'node:crypto';
import { ValidationError } from '@meowdeploy/shared';

export const DEFAULT_SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 64,
  maxmem: 64 * 1024 * 1024,
} as const;

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_BYTES = 1024;
const SALT_BYTES = 16;

export function validatePasswordStrength(password: string): void {
  if (typeof password !== 'string' || password.length === 0) {
    throw new ValidationError('Password is required.');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    );
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new ValidationError(`Password must not exceed ${MAX_PASSWORD_BYTES} bytes.`);
  }
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keyLen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  validatePasswordStrength(password);
  const salt = crypto.randomBytes(SALT_BYTES);
  const { N, r, p, keyLen, maxmem } = DEFAULT_SCRYPT_PARAMS;
  const derived = await scryptAsync(password, salt, keyLen, { N, r, p, maxmem });
  return `$scrypt$n=${N},r=${r},p=${p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

interface ParsedScryptHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

function parseScryptHash(storedHash: string): ParsedScryptHash | null {
  const parts = storedHash.split('$');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'scrypt') {
    return null;
  }

  const paramMatch = /^n=(\d+),r=(\d+),p=(\d+)$/.exec(parts[2] ?? '');
  if (!paramMatch) return null;

  const N = Number.parseInt(paramMatch[1]!, 10);
  const r = Number.parseInt(paramMatch[2]!, 10);
  const p = Number.parseInt(paramMatch[3]!, 10);

  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 1024 ||
    N > 1 << 20 ||
    (N & (N - 1)) !== 0 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 16
  ) {
    return null;
  }

  const salt = Buffer.from(parts[3] ?? '', 'base64');
  const hash = Buffer.from(parts[4] ?? '', 'base64');
  if (salt.byteLength < 8 || hash.byteLength < 16 || hash.byteLength > 128) {
    return null;
  }

  return { N, r, p, salt, hash };
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    typeof storedHash !== 'string' ||
    Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES
  ) {
    return false;
  }

  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;

  try {
    const derived = await scryptAsync(password, parsed.salt, parsed.hash.byteLength, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: DEFAULT_SCRYPT_PARAMS.maxmem,
    });
    if (derived.byteLength !== parsed.hash.byteLength) return false;
    return crypto.timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

export function needsPasswordRehash(storedHash: string): boolean {
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return true;
  return (
    parsed.N < DEFAULT_SCRYPT_PARAMS.N ||
    parsed.r < DEFAULT_SCRYPT_PARAMS.r ||
    parsed.p < DEFAULT_SCRYPT_PARAMS.p ||
    parsed.hash.byteLength < DEFAULT_SCRYPT_PARAMS.keyLen
  );
}
