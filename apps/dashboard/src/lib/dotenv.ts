export interface ParsedDotenvEntry {
  key: string;
  value: string;
  lineNumber: number;
}

export interface DotenvParseError {
  lineNumber: number;
  message: string;
}

export interface DotenvParseResult {
  entries: ParsedDotenvEntry[];
  errors: DotenvParseError[];
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_BULK_ENV_VARS = 100;

/**
 * Parses `.env` style text into validated key/value pairs for bulk upsert.
 * Reports exact per-line errors without silently discarding malformed lines.
 */
export function parseDotenvText(input: string): DotenvParseResult {
  const lines = input.split(/\r?\n/);
  const errors: DotenvParseError[] = [];
  const byKey = new Map<string, ParsedDotenvEntry>();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trimStart()
      : trimmed;

    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      errors.push({
        lineNumber,
        message: 'Expected KEY=VALUE format.',
      });
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      errors.push({
        lineNumber,
        message: `Invalid key '${key}'. Use letters, numbers, and underscores starting with a letter or _.`,
      });
      continue;
    }
    if (key.length > 128) {
      errors.push({
        lineNumber,
        message: `Key '${key.slice(0, 24)}…' exceeds 128 characters.`,
      });
      continue;
    }

    let rawValue = withoutExport.slice(eqIndex + 1).trim();
    let value: string;

    if (rawValue.startsWith('"')) {
      if (rawValue.length < 2 || !rawValue.endsWith('"')) {
        errors.push({
          lineNumber,
          message: `Unterminated double-quoted value for '${key}'.`,
        });
        continue;
      }
      value = rawValue
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    } else if (rawValue.startsWith("'")) {
      if (rawValue.length < 2 || !rawValue.endsWith("'")) {
        errors.push({
          lineNumber,
          message: `Unterminated single-quoted value for '${key}'.`,
        });
        continue;
      }
      value = rawValue.slice(1, -1);
    } else {
      // Strip inline comment only when preceded by whitespace (keeps URLs with # fragments intact unless spaced).
      const commentIdx = rawValue.search(/\s+#/);
      if (commentIdx !== -1) {
        rawValue = rawValue.slice(0, commentIdx).trimEnd();
      }
      value = rawValue;
    }

    if (value.length > 32_768) {
      errors.push({
        lineNumber,
        message: `Value for '${key}' exceeds 32,768 characters.`,
      });
      continue;
    }

    byKey.set(key, { key, value, lineNumber });
  }

  const entries = Array.from(byKey.values());
  if (entries.length > MAX_BULK_ENV_VARS) {
    errors.push({
      lineNumber: lines.length,
      message: `Bulk import supports at most ${MAX_BULK_ENV_VARS} variables at once (found ${entries.length}).`,
    });
  }

  return { entries, errors };
}
