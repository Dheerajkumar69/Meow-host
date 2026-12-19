import crypto from 'node:crypto';
import { constantTimeEqual, hashToken } from './tokens.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }

  return output;
}

export function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid base32 character '${ch}'.`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

export function generateTotpSecret(bytes = 20): string {
  return base32Encode(crypto.randomBytes(bytes));
}

export interface TotpOptions {
  timestampMs?: number;
  periodSeconds?: number;
  digits?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512';
}

export function computeTotpStep(timestampMs = Date.now(), periodSeconds = 30): number {
  return Math.floor(timestampMs / 1000 / periodSeconds);
}

export function generateTotpCode(secretBase32: string, options: TotpOptions = {}): string {
  const periodSeconds = options.periodSeconds ?? 30;
  const digits = options.digits ?? 6;
  const algorithm = options.algorithm ?? 'sha1';
  const counter = computeTotpStep(options.timestampMs ?? Date.now(), periodSeconds);

  const key = base32Decode(secretBase32);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));

  const digest = crypto.createHmac(algorithm, key).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

export interface VerifyTotpOptions extends TotpOptions {
  window?: number;
  lastUsedStep?: number | null;
}

export interface VerifyTotpResult {
  valid: boolean;
  matchedStep: number | null;
}

export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options: VerifyTotpOptions = {},
): VerifyTotpResult {
  const digits = options.digits ?? 6;
  const periodSeconds = options.periodSeconds ?? 30;
  const window = options.window ?? 1;
  const algorithm = options.algorithm ?? 'sha1';
  const cleanedCode = code.replace(/\s/g, '');

  if (!new RegExp(`^\\d{${digits}}$`).test(cleanedCode)) {
    return { valid: false, matchedStep: null };
  }

  const baseStep = computeTotpStep(options.timestampMs ?? Date.now(), periodSeconds);

  for (let delta = -window; delta <= window; delta += 1) {
    const step = baseStep + delta;
    if (step < 0) continue;
    if (options.lastUsedStep !== null && options.lastUsedStep !== undefined && step <= options.lastUsedStep) {
      continue;
    }

    const candidate = generateTotpCode(secretBase32, {
      timestampMs: step * periodSeconds * 1000,
      periodSeconds,
      digits,
      algorithm,
    });
    if (constantTimeEqual(candidate, cleanedCode)) {
      return { valid: true, matchedStep: step };
    }
  }

  return { valid: false, matchedStep: null };
}

export function buildOtpauthUri(params: {
  issuer: string;
  accountName: string;
  secret: string;
  digits?: number;
  periodSeconds?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512';
}): string {
  const issuer = encodeURIComponent(params.issuer);
  const label = `${issuer}:${encodeURIComponent(params.accountName)}`;
  const query = new URLSearchParams({
    secret: params.secret,
    issuer: params.issuer,
    algorithm: (params.algorithm ?? 'sha1').toUpperCase(),
    digits: String(params.digits ?? 6),
    period: String(params.periodSeconds ?? 30),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

export function generateRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

export function hashRecoveryCode(code: string): string {
  return hashToken(code.replace(/[\s-]/g, '').toUpperCase());
}
