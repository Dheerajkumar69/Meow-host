export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
  /(?:^|[_-])(?:pass(?:word|wd|phrase)?|secret|token|api[-_]?key|auth(?:orization)?|cookie|session[-_]?id|private[-_]?key|access[-_]?key|client[-_]?secret|credential|dsn|encryption[-_]?key|totp)(?:$|[_-])|authorization|set-cookie|x-api-key/i;

const SECRET_STRING_RULES: readonly (readonly [RegExp, string])[] = [
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  // Bearer / Basic authorization values
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
  // Basic auth credentials inside URLs (scheme://user:pass@host)
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi, `$1${REDACTED}$3`],
  // Common provider token prefixes
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, REDACTED],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, REDACTED],
  // Inline key=value assignments for sensitive names
  [
    /(\b(?:password|passwd|secret|token|api_?key|client_?secret|access_?token|private_?key)\s*[:=]\s*["']?)([^\s"',;}{]{4,})/gi,
    `$1${REDACTED}`,
  ],
];

function normalizeKeyForMatch(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(normalizeKeyForMatch(key));
}

export function redactString(input: string, extraSecrets: readonly string[] = []): string {
  let output = input;

  for (const secret of extraSecrets) {
    if (secret.length >= 4 && output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }

  for (const [pattern, replacement] of SECRET_STRING_RULES) {
    output = output.replace(pattern, replacement);
  }

  return output;
}

export interface RedactOptions {
  maxDepth?: number;
  extraSecrets?: readonly string[];
}

export function redactValue(
  value: unknown,
  options: RedactOptions = {},
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  const maxDepth = options.maxDepth ?? 8;
  const extraSecrets = options.extraSecrets ?? [];

  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, extraSecrets);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol' || typeof value === 'function') return String(value);
  if (value instanceof Date) return value.toISOString();

  if (typeof value !== 'object') return String(value);

  if (seen.has(value)) return '[Circular]';
  if (depth >= maxDepth) return '[MaxDepth]';
  seen.add(value);

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactString(value.message, extraSecrets),
    };
    if (value.stack) {
      out.stack = redactString(value.stack, extraSecrets);
    }
    return out;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, options, depth + 1, seen));
  }

  const record: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      record[key] = REDACTED;
    } else {
      record[key] = redactValue(entry, options, depth + 1, seen);
    }
  }
  return record;
}
