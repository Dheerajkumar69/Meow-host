import { z } from 'zod';

export const CLI_VERSION = '0.1.0';
export const DEFAULT_SERVER_URL = 'http://127.0.0.1:4100';
export const PROJECT_LINK_FILENAME = '.meowdeploy.json';

export const CliExitCode = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  UNSUPPORTED: 4,
} as const;

export type CliExitCodeValue = (typeof CliExitCode)[keyof typeof CliExitCode];

export class CliError extends Error {
  public readonly exitCode: CliExitCodeValue;
  public readonly code: string;
  public readonly details: Record<string, unknown> | undefined;

  constructor(
    message: string,
    options?: {
      exitCode?: CliExitCodeValue;
      code?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = 'CliError';
    this.exitCode = options?.exitCode ?? CliExitCode.ERROR;
    this.code = options?.code ?? 'CLI_ERROR';
    this.details = options?.details;
  }
}

export const ProjectLinkSchema = z.object({
  version: z.literal(1).default(1),
  serverUrl: z.string().url().optional(),
  projectId: z.string().min(1).optional(),
  projectSlug: z.string().min(1).optional(),
  appId: z.string().min(1).optional(),
  appSlug: z.string().min(1).optional(),
  environment: z.enum(['production', 'preview', 'development']).optional(),
});

export type ProjectLinkConfig = z.infer<typeof ProjectLinkSchema>;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  stdin: NodeJS.ReadableStream;
  isTTY: boolean;
}

export interface CliContext {
  io: CliIo;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  fetchImpl: typeof fetch;
  json: boolean;
  nonInteractive: boolean;
  allowInsecureHttp: boolean;
  timeoutMs: number;
  serverUrlOverride: string | undefined;
  homeDir: string;
  now: () => Date;
}

export interface FlagParseResult {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Deterministic flag parser supporting --flag, --flag=value, --flag value, --no-flag, and short aliases.
 */
export function parseCommandArgs(
  args: readonly string[],
  spec: {
    booleans?: readonly string[];
    strings?: readonly string[];
    aliases?: Readonly<Record<string, string>>;
  } = {},
): FlagParseResult {
  const boolSet = new Set(spec.booleans ?? []);
  const strSet = new Set(spec.strings ?? []);
  const aliases = spec.aliases ?? {};
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }

    if (token.startsWith('--no-') && token.length > 5) {
      const name = token.slice(5);
      if (boolSet.has(name)) {
        flags[name] = false;
        continue;
      }
      throw new CliError(`Unknown flag '--no-${name}'.`, {
        exitCode: CliExitCode.USAGE,
        code: 'UNKNOWN_FLAG',
      });
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

      if (boolSet.has(name)) {
        if (inlineVal !== undefined) {
          if (inlineVal === 'true') flags[name] = true;
          else if (inlineVal === 'false') flags[name] = false;
          else {
            throw new CliError(`Boolean flag '--${name}' must be true or false.`, {
              exitCode: CliExitCode.USAGE,
              code: 'INVALID_FLAG',
            });
          }
        } else {
          flags[name] = true;
        }
        continue;
      }

      if (strSet.has(name)) {
        if (inlineVal !== undefined) {
          flags[name] = inlineVal;
        } else {
          const next = args[i + 1];
          if (next === undefined) {
            throw new CliError(`Flag '--${name}' requires a value.`, {
              exitCode: CliExitCode.USAGE,
              code: 'MISSING_FLAG_VALUE',
            });
          }
          flags[name] = next;
          i += 1;
        }
        continue;
      }

      throw new CliError(`Unknown flag '--${name}'.`, {
        exitCode: CliExitCode.USAGE,
        code: 'UNKNOWN_FLAG',
      });
    }

    if (token.startsWith('-') && token.length > 1) {
      const mapped = aliases[token];
      if (!mapped) {
        throw new CliError(`Unknown short flag '${token}'.`, {
          exitCode: CliExitCode.USAGE,
          code: 'UNKNOWN_FLAG',
        });
      }
      if (boolSet.has(mapped)) {
        flags[mapped] = true;
        continue;
      }
      if (strSet.has(mapped)) {
        const next = args[i + 1];
        if (next === undefined) {
          throw new CliError(`Flag '${token}' requires a value.`, {
            exitCode: CliExitCode.USAGE,
            code: 'MISSING_FLAG_VALUE',
          });
        }
        flags[mapped] = next;
        i += 1;
        continue;
      }
    }

    positionals.push(token);
  }

  return { positionals, flags };
}
