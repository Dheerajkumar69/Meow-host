import path from 'node:path';
import { assertPathWithinBase, BuildError } from '@meowdeploy/shared';

export interface ResolvedBuildCommand {
  command: string;
  args: string[];
  /**
   * True only when an explicit user-configured shell string override is executed
   * via `/bin/sh -c`. Platform-detected commands always stay `false` (arg array).
   */
  trustedProjectCode: boolean;
  displayCommand: string;
}

export function resolveCommandSpec(
  spec: readonly string[] | string,
  label: string,
): ResolvedBuildCommand {
  if (Array.isArray(spec)) {
    if (spec.length === 0 || !spec[0] || spec[0].trim() === '') {
      throw new BuildError(`${label} command array must contain an executable.`);
    }
    const [executable, ...args] = spec;
    if (executable.includes('\0') || args.some((a) => a.includes('\0'))) {
      throw new BuildError(`${label} command contains forbidden null bytes.`);
    }
    return {
      command: executable,
      args,
      trustedProjectCode: false,
      displayCommand: spec.join(' '),
    };
  }

  const trimmed = (spec as string).trim();
  if (!trimmed) {
    throw new BuildError(`${label} command string must not be empty.`);
  }
  if (trimmed.includes('\0')) {
    throw new BuildError(`${label} command contains forbidden null bytes.`);
  }
  return {
    command: '/bin/sh',
    args: ['-c', trimmed],
    trustedProjectCode: true,
    displayCommand: trimmed,
  };
}

export function resolveContainedDir(
  baseDir: string,
  relativeDir: string | null | undefined,
  label: string,
): string {
  const rel = (relativeDir ?? '.').trim() || '.';
  if (path.isAbsolute(rel)) {
    throw new BuildError(`${label} must be a relative path within the application source.`);
  }
  return assertPathWithinBase(baseDir, path.resolve(baseDir, rel));
}
