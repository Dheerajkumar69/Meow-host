import crypto from 'node:crypto';
import { safeFetch, validateOutboundUrl } from '@meowdeploy/security';
import { GitError, redactString } from '@meowdeploy/shared';
import type { ProviderRequestOptions, WebhookHeaders, WebhookSignatureResult } from './types.js';

const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;

export function getHeaderValue(headers: WebhookHeaders, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  }
  return undefined;
}

/**
 * Constant-time equality comparison for strings of arbitrary length.
 * Both inputs are SHA-256 hashed before `timingSafeEqual` so secret length is not leaked.
 */
export function constantTimeStringEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Verifies a `sha256=<hex>` HMAC-SHA256 webhook signature over the exact raw request bytes.
 */
export function verifyHmacSha256Signature(
  rawBody: Buffer,
  headerValue: string | undefined,
  secret: string,
  prefix = 'sha256=',
): WebhookSignatureResult {
  if (!secret) {
    return { valid: false, reason: 'Webhook secret is not configured.' };
  }
  if (!headerValue) {
    return { valid: false, reason: 'Missing webhook signature header.' };
  }
  const trimmed = headerValue.trim();
  if (prefix && !trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    return { valid: false, reason: `Signature must start with '${prefix}'.` };
  }
  const receivedHex = prefix ? trimmed.slice(prefix.length) : trimmed;
  if (!/^[0-9a-f]{64}$/i.test(receivedHex)) {
    return { valid: false, reason: 'Webhook signature is malformed or truncated.' };
  }

  const expectedDigest = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const receivedDigest = Buffer.from(receivedHex, 'hex');
  if (expectedDigest.length !== receivedDigest.length) {
    return { valid: false, reason: 'Webhook signature length mismatch.' };
  }

  return crypto.timingSafeEqual(expectedDigest, receivedDigest)
    ? { valid: true }
    : { valid: false, reason: 'Webhook HMAC-SHA256 signature mismatch.' };
}

export function computePayloadSha256(rawBody: Buffer): string {
  return crypto.createHash('sha256').update(rawBody).digest('hex');
}

export function buildFallbackDeliveryId(rawBody: Buffer, prefix: string): string {
  return `${prefix}-${computePayloadSha256(rawBody).slice(0, 32)}`;
}

/**
 * Normalizes and SSRF-validates a provider API base URL (public HTTPS only).
 */
export async function validateApiBaseUrl(
  rawUrl: string | null | undefined,
  defaultUrl: string,
  options: Pick<ProviderRequestOptions, 'dnsResolver'> = {},
): Promise<string> {
  const candidate = (rawUrl?.trim() || defaultUrl).replace(/\/+$/, '');
  if (!candidate || candidate.includes('\0') || /[\r\n]/.test(candidate)) {
    throw new GitError('Provider API base URL is invalid.');
  }
  const validated = await validateOutboundUrl(candidate, {
    allowedProtocols: ['https:'],
    allowCredentials: false,
    ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
  });
  return validated.url.toString().replace(/\/+$/, '');
}

export interface ProviderJsonResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
  text: string;
}

export async function providerJsonRequest<T = unknown>(input: {
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
  secretsToRedact?: readonly string[];
  options?: ProviderRequestOptions;
}): Promise<ProviderJsonResponse<T>> {
  const secrets = input.secretsToRedact ?? [];
  const res = await safeFetch(input.url, {
    method: input.method ?? 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'MeowDeploy/0.1',
      ...input.headers,
      ...(input.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    allowedProtocols: ['https:'],
    allowCredentials: false,
    maxRedirects: 2,
    timeoutMs: input.options?.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
    maxResponseBytes: MAX_PROVIDER_RESPONSE_BYTES,
    ...(input.options?.fetchImpl ? { fetchImpl: input.options.fetchImpl } : {}),
    ...(input.options?.dnsResolver ? { dnsResolver: input.options.dnsResolver } : {}),
  });

  const text = res.body.toString('utf8');
  let data: unknown = null;
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  return {
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    headers: res.headers,
    data: data as T,
    text: redactString(text, secrets).slice(0, 500),
  };
}

export function extractErrorMessage(data: unknown, fallback: string, secrets: readonly string[]): string {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return redactString(obj.message.trim(), secrets).slice(0, 300);
    }
    if (obj.error && typeof obj.error === 'object') {
      const inner = obj.error as Record<string, unknown>;
      if (typeof inner.message === 'string' && inner.message.trim()) {
        return redactString(inner.message.trim(), secrets).slice(0, 300);
      }
    }
    if (typeof obj.error === 'string' && obj.error.trim()) {
      return redactString(obj.error.trim(), secrets).slice(0, 300);
    }
  }
  return redactString(fallback, secrets).slice(0, 300);
}

export function parseJsonBody(rawBody: Buffer): Record<string, unknown> {
  if (rawBody.length === 0) {
    throw new GitError('Webhook payload body is empty.', { statusCode: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new GitError('Webhook payload is not valid JSON.', { statusCode: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GitError('Webhook payload must be a JSON object.', { statusCode: 400 });
  }
  return parsed as Record<string, unknown>;
}

export function splitOwnerRepo(fullName: string | null | undefined): {
  owner: string | null;
  name: string | null;
  fullName: string | null;
} {
  if (!fullName || typeof fullName !== 'string') {
    return { owner: null, name: null, fullName: null };
  }
  const cleaned = fullName.trim().replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length < 2) {
    return { owner: null, name: parts[0] ?? null, fullName: cleaned || null };
  }
  return {
    owner: parts.slice(0, parts.length - 1).join('/'),
    name: parts[parts.length - 1]!,
    fullName: cleaned,
  };
}

export function isMatchingRepositoryIdentity(
  expected: { owner: string | null; name: string | null },
  actual: { owner: string | null; name: string | null; fullName: string | null },
): boolean {
  if (!expected.owner || !expected.name) return false;
  const expectedFull = `${expected.owner}/${expected.name}`.toLowerCase();
  if (actual.fullName) {
    return actual.fullName.trim().replace(/\.git$/i, '').toLowerCase() === expectedFull;
  }
  if (actual.owner && actual.name) {
    return `${actual.owner}/${actual.name}`.toLowerCase() === expectedFull;
  }
  return false;
}
