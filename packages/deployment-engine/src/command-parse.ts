import { BuildError } from '@meowdeploy/shared';

const SHELL_METACHARS = /[|&;<>()$`\\*?\[\]{}~]/;

/**
 * Normalizes a start command into an argv array for `ProcessSupervisor`.
 * Plain commands without shell metacharacters are tokenized directly (`shell: false`).
 * Commands containing shell operators run via `['/bin/sh', '-c', raw]` as trusted project code.
 */
export function parseStartCommand(raw: string | readonly string[] | null | undefined): string[] | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    if (raw.length === 0 || !raw[0] || raw[0].trim() === '') return null;
    if (raw.some((part) => part.includes('\0'))) {
      throw new BuildError('Start command contains forbidden null bytes.');
    }
    return [...raw];
  }

  const trimmed = (raw as string).trim();
  if (!trimmed) return null;
  if (trimmed.includes('\0')) {
    throw new BuildError('Start command contains forbidden null bytes.');
  }
  if (SHELL_METACHARS.test(trimmed)) {
    return ['/bin/sh', '-c', trimmed];
  }

  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    return ['/bin/sh', '-c', trimmed];
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args.length > 0 ? args : null;
}
