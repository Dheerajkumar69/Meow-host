import type { ArchiveFormat } from '@meowdeploy/git-provider';
import { RuntimeError } from '@meowdeploy/shared';
import { compareVersions } from './system-info.js';

export const SUPPORTED_RUNTIMES = ['node', 'bun', 'deno', 'go', 'python', 'java'] as const;
export type SupportedRuntimeName = (typeof SUPPORTED_RUNTIMES)[number];

const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;

export function assertValidRuntimeVersion(version: string): string {
  const trimmed = version.trim().replace(/^v/i, '');
  if (!EXACT_VERSION_PATTERN.test(trimmed)) {
    throw new RuntimeError(
      `Runtime version '${version}' must be an exact pinned semantic version (e.g. '22.14.0').`,
    );
  }
  return trimmed;
}

export function parseSha256SumsFile(content: string, targetFilename: string): string {
  const matches: string[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // Supports standard "<64-hex>  <filename>" and "<64-hex> *<filename>" formats.
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const file = match[2]!.trim().replace(/^\.\//, '');
    if (file === targetFilename) {
      matches.push(hash);
    }
  }
  if (matches.length === 0) {
    throw new RuntimeError(
      `SHA-256 checksum entry for '${targetFilename}' was not found in release metadata.`,
    );
  }
  const unique = new Set(matches);
  if (unique.size > 1) {
    throw new RuntimeError(
      `Ambiguous SHA-256 checksum entries found for '${targetFilename}'.`,
    );
  }
  return matches[0]!;
}

export interface RuntimeDownloadPlan {
  runtimeName: SupportedRuntimeName;
  version: string;
  arch: string;
  filename: string;
  archiveUrl: string;
  archiveFormat: ArchiveFormat;
  stripComponents: number;
  binaryRelPath: string;
  binDirRelPath: string;
  smokeTestArgs: readonly string[];
  glibcMin: string | null;
  resolveExpectedSha256: (fetchText: (url: string) => Promise<string>) => Promise<string>;
}

export interface RuntimeAdapter {
  readonly runtimeName: SupportedRuntimeName;
  readonly supportsOfficialDownload: boolean;
  planDownload(version: string, os: NodeJS.Platform, arch: string): RuntimeDownloadPlan;
}

const nodeAdapter: RuntimeAdapter = {
  runtimeName: 'node',
  supportsOfficialDownload: true,
  planDownload(rawVersion, os, arch) {
    if (os !== 'linux') {
      throw new RuntimeError(`Official Node.js managed install currently targets Linux (got '${os}').`);
    }
    if (arch !== 'x64' && arch !== 'arm64') {
      throw new RuntimeError(`Unsupported architecture '${arch}' for Node.js runtime.`);
    }
    const version = assertValidRuntimeVersion(rawVersion);
    const filename = `node-v${version}-linux-${arch}.tar.xz`;
    const baseUrl = `https://nodejs.org/dist/v${version}`;
    const glibcMin = compareVersions(version, '18.0.0') >= 0 ? '2.28' : '2.17';
    return {
      runtimeName: 'node',
      version,
      arch,
      filename,
      archiveUrl: `${baseUrl}/${filename}`,
      archiveFormat: 'tar.xz',
      stripComponents: 1,
      binaryRelPath: 'bin/node',
      binDirRelPath: 'bin',
      smokeTestArgs: ['--version'],
      glibcMin,
      resolveExpectedSha256: async (fetchText) => {
        const sums = await fetchText(`${baseUrl}/SHASUMS256.txt`);
        return parseSha256SumsFile(sums, filename);
      },
    };
  },
};

const bunAdapter: RuntimeAdapter = {
  runtimeName: 'bun',
  supportsOfficialDownload: true,
  planDownload(rawVersion, os, arch) {
    if (os !== 'linux') {
      throw new RuntimeError(`Official Bun managed install currently targets Linux (got '${os}').`);
    }
    if (arch !== 'x64' && arch !== 'arm64') {
      throw new RuntimeError(`Unsupported architecture '${arch}' for Bun runtime.`);
    }
    const version = assertValidRuntimeVersion(rawVersion);
    const bunArch = arch === 'arm64' ? 'aarch64' : 'x64';
    const filename = `bun-linux-${bunArch}.zip`;
    const baseUrl = `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
    return {
      runtimeName: 'bun',
      version,
      arch,
      filename,
      archiveUrl: `${baseUrl}/${filename}`,
      archiveFormat: 'zip',
      stripComponents: 1,
      binaryRelPath: 'bun',
      binDirRelPath: '.',
      smokeTestArgs: ['--version'],
      glibcMin: '2.27',
      resolveExpectedSha256: async (fetchText) => {
        const sums = await fetchText(`${baseUrl}/SHASUMS256.txt`);
        return parseSha256SumsFile(sums, filename);
      },
    };
  },
};

const denoAdapter: RuntimeAdapter = {
  runtimeName: 'deno',
  supportsOfficialDownload: true,
  planDownload(rawVersion, os, arch) {
    if (os !== 'linux') {
      throw new RuntimeError(`Official Deno managed install currently targets Linux (got '${os}').`);
    }
    if (arch !== 'x64' && arch !== 'arm64') {
      throw new RuntimeError(`Unsupported architecture '${arch}' for Deno runtime.`);
    }
    const version = assertValidRuntimeVersion(rawVersion);
    const triple = arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
    const filename = `deno-${triple}.zip`;
    const baseUrl = `https://github.com/denoland/deno/releases/download/v${version}`;
    return {
      runtimeName: 'deno',
      version,
      arch,
      filename,
      archiveUrl: `${baseUrl}/${filename}`,
      archiveFormat: 'zip',
      stripComponents: 0,
      binaryRelPath: 'deno',
      binDirRelPath: '.',
      smokeTestArgs: ['--version'],
      glibcMin: '2.28',
      resolveExpectedSha256: async (fetchText) => {
        const text = await fetchText(`${baseUrl}/${filename}.sha256sum`);
        return parseSha256SumsFile(text, filename);
      },
    };
  },
};

const goAdapter: RuntimeAdapter = {
  runtimeName: 'go',
  supportsOfficialDownload: true,
  planDownload(rawVersion, os, arch) {
    if (os !== 'linux') {
      throw new RuntimeError(`Official Go managed install currently targets Linux (got '${os}').`);
    }
    if (arch !== 'x64' && arch !== 'arm64') {
      throw new RuntimeError(`Unsupported architecture '${arch}' for Go runtime.`);
    }
    const version = assertValidRuntimeVersion(rawVersion);
    const goArch = arch === 'x64' ? 'amd64' : 'arm64';
    const filename = `go${version}.linux-${goArch}.tar.gz`;
    return {
      runtimeName: 'go',
      version,
      arch,
      filename,
      archiveUrl: `https://go.dev/dl/${filename}`,
      archiveFormat: 'tar.gz',
      stripComponents: 1,
      binaryRelPath: 'bin/go',
      binDirRelPath: 'bin',
      smokeTestArgs: ['version'],
      glibcMin: null,
      resolveExpectedSha256: async (fetchText) => {
        const raw = await fetchText('https://go.dev/dl/?mode=json&include=all');
        const list = JSON.parse(raw) as Array<{
          version: string;
          files: Array<{ filename: string; sha256: string }>;
        }>;
        for (const rel of list) {
          if (rel.version !== `go${version}`) continue;
          const file = rel.files.find((f) => f.filename === filename);
          if (file?.sha256 && /^[0-9a-f]{64}$/i.test(file.sha256)) {
            return file.sha256.toLowerCase();
          }
        }
        throw new RuntimeError(`SHA-256 checksum for '${filename}' was not found in Go release metadata.`);
      },
    };
  },
};

const pythonAdapter: RuntimeAdapter = {
  runtimeName: 'python',
  supportsOfficialDownload: false,
  planDownload(rawVersion) {
    assertValidRuntimeVersion(rawVersion);
    throw new RuntimeError(
      'Automatic official Python binary download requires a pinned python-build-standalone release URL. Use host Python or provide a verified customSource.',
      { statusCode: 501 },
    );
  },
};

const javaAdapter: RuntimeAdapter = {
  runtimeName: 'java',
  supportsOfficialDownload: false,
  planDownload(rawVersion) {
    assertValidRuntimeVersion(rawVersion);
    throw new RuntimeError(
      'Automatic official Java (Temurin) binary download requires a pinned release URL. Use host Java or provide a verified customSource.',
      { statusCode: 501 },
    );
  },
};

const ADAPTERS: Readonly<Record<SupportedRuntimeName, RuntimeAdapter>> = {
  node: nodeAdapter,
  bun: bunAdapter,
  deno: denoAdapter,
  go: goAdapter,
  python: pythonAdapter,
  java: javaAdapter,
};

export function getRuntimeAdapter(runtimeName: SupportedRuntimeName): RuntimeAdapter {
  const adapter = ADAPTERS[runtimeName];
  if (!adapter) {
    throw new RuntimeError(`Unsupported runtime '${runtimeName}'.`);
  }
  return adapter;
}

export function listRuntimeAdapters(): Array<{
  runtimeName: SupportedRuntimeName;
  supportsOfficialDownload: boolean;
}> {
  return SUPPORTED_RUNTIMES.map((name) => ({
    runtimeName: name,
    supportsOfficialDownload: ADAPTERS[name].supportsOfficialDownload,
  }));
}
