import crypto from 'node:crypto';

export function generateId(prefix?: string): string {
  const hex = crypto.randomBytes(12).toString('hex');
  return prefix ? `${prefix}-${hex}` : hex;
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signHmacSha256(secret: string, payload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmacSha256(
  secret: string,
  payload: string | Buffer,
  providedSignature: string,
): boolean {
  if (!secret || !providedSignature) return false;
  const cleaned = providedSignature.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleaned)) return false;

  const expected = signHmacSha256(secret, payload);
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(cleaned, 'hex'));
}
