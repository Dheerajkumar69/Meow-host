import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSafeCommand } from '@meowdeploy/shared';

export type LibcKind = 'glibc' | 'musl' | 'unknown';

export interface HostPlatformInfo {
  os: NodeJS.Platform;
  arch: NodeJS.Architecture;
  target: string;
  libc: LibcKind;
  glibcVersion: string | null;
}

export interface ProbedTool {
  name: string;
  binary: string;
  available: boolean;
  path: string | null;
  version: string | null;
  rawOutput: string | null;
  error?: string;
}

export function parseGlibcVersionFromLddOutput(output: string): {
  libc: LibcKind;
  glibcVersion: string | null;
} {
  const lower = output.toLowerCase();
  if (lower.includes('musl')) {
    return { libc: 'musl', glibcVersion: null };
  }
  const match = /(?:gnu libc|glibc)\)?\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i.exec(output);
  if (match?.[1]) {
    return { libc: 'glibc', glibcVersion: match[1] };
  }
  return { libc: 'unknown', glibcVersion: null };
}

export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/i, '')
      .split(/[-+]/)[0]!
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export function isGlibcCompatible(
  host: Pick<HostPlatformInfo, 'libc' | 'glibcVersion'>,
  requiredGlibc: string | null | undefined,
): { compatible: boolean; reason?: string } {
  if (!requiredGlibc) return { compatible: true };
  if (host.libc === 'musl') {
    return {
      compatible: false,
      reason: `Host uses musl libc, but runtime requires GNU glibc >= ${requiredGlibc}.`,
    };
  }
  if (!host.glibcVersion) {
    return {
      compatible: true,
      reason: `Unable to determine host glibc version; runtime expects >= ${requiredGlibc}.`,
    };
  }
  if (compareVersions(host.glibcVersion, requiredGlibc) < 0) {
    return {
      compatible: false,
      reason: `Host glibc ${host.glibcVersion} is older than required glibc ${requiredGlibc}.`,
    };
  }
  return { compatible: true };
}

export function normalizeTargetArch(arch: NodeJS.Architecture = process.arch): string {
  if (arch === 'x64') return 'x64';
  if (arch === 'arm64') return 'arm64';
  return arch;
}

export async function detectHostPlatform(): Promise<HostPlatformInfo> {
  const platform = os.platform();
  const arch = os.arch() as NodeJS.Architecture;
  const target = `${platform}-${normalizeTargetArch(arch)}`;

  if (platform !== 'linux') {
    return { os: platform, arch, target, libc: 'unknown', glibcVersion: null };
  }

  // Try `ldd --version` first.
  try {
    const res = await runSafeCommand({
      command: 'ldd',
      args: ['--version'],
      timeoutMs: 3_000,
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    const parsed = parseGlibcVersionFromLddOutput(combined);
    if (parsed.libc !== 'unknown') {
      return { os: platform, arch, target, ...parsed };
    }
  } catch {
    // Fall back to Node process.report.
  }

  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    const glibcVersion = report?.header?.glibcVersionRuntime;
    if (typeof glibcVersion === 'string' && glibcVersion.length > 0) {
      return { os: platform, arch, target, libc: 'glibc', glibcVersion };
    }
  } catch {
    // Ignore report errors.
  }

  return { os: platform, arch, target, libc: 'unknown', glibcVersion: null };
}

function findExecutableInPath(binary: string, pathEnv?: string): string | null {
  const search = pathEnv ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  for (const dir of search.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Keep scanning PATH.
    }
  }
  return null;
}

const PROBE_DEFS: ReadonlyArray<{ name: string; binary: string; args: readonly string[] }> = [
  { name: 'node', binary: 'node', args: ['--version'] },
  { name: 'npm', binary: 'npm', args: ['--version'] },
  { name: 'pnpm', binary: 'pnpm', args: ['--version'] },
  { name: 'yarn', binary: 'yarn', args: ['--version'] },
  { name: 'bun', binary: 'bun', args: ['--version'] },
  { name: 'deno', binary: 'deno', args: ['--version'] },
  { name: 'python3', binary: 'python3', args: ['--version'] },
  { name: 'pip3', binary: 'pip3', args: ['--version'] },
  { name: 'go', binary: 'go', args: ['version'] },
  { name: 'cargo', binary: 'cargo', args: ['--version'] },
  { name: 'rustc', binary: 'rustc', args: ['--version'] },
  { name: 'java', binary: 'java', args: ['-version'] },
  { name: 'php', binary: 'php', args: ['--version'] },
];

function extractVersion(raw: string): string | null {
  const firstLine = raw.split('\n')[0]?.trim() ?? '';
  const match = /([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-+][A-Za-z0-9._-]+)?)/.exec(firstLine);
  return match?.[1] ?? (firstLine || null);
}

export async function probeInstalledRuntimes(options?: {
  pathEnv?: string;
  timeoutMs?: number;
}): Promise<Record<string, ProbedTool>> {
  const timeoutMs = options?.timeoutMs ?? 4_000;
  const results = await Promise.all(
    PROBE_DEFS.map(async (def): Promise<ProbedTool> => {
      const binPath = findExecutableInPath(def.binary, options?.pathEnv);
      if (!binPath) {
        return {
          name: def.name,
          binary: def.binary,
          available: false,
          path: null,
          version: null,
          rawOutput: null,
          error: `'${def.binary}' was not found in PATH.`,
        };
      }
      try {
        const res = await runSafeCommand({
          command: binPath,
          args: def.args,
          timeoutMs,
          ...(options?.pathEnv ? { env: { PATH: options.pathEnv } } : {}),
        });
        const combined = `${res.stdout}\n${res.stderr}`.trim();
        if (res.exitCode !== 0 || res.timedOut) {
          return {
            name: def.name,
            binary: def.binary,
            available: false,
            path: binPath,
            version: null,
            rawOutput: combined || null,
            error: res.timedOut
              ? `'${def.binary}' version check timed out.`
              : `'${def.binary}' exited with code ${res.exitCode}.`,
          };
        }
        return {
          name: def.name,
          binary: def.binary,
          available: true,
          path: binPath,
          version: extractVersion(combined),
          rawOutput: combined.split('\n')[0]?.trim() ?? null,
        };
      } catch (err) {
        return {
          name: def.name,
          binary: def.binary,
          available: false,
          path: binPath,
          version: null,
          rawOutput: null,
          error: err instanceof Error ? err.message : 'Failed to execute binary.',
        };
      }
    }),
  );

  const map: Record<string, ProbedTool> = {};
  for (const item of results) {
    map[item.name] = item;
  }
  return map;
}
