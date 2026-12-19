import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { sha256FileStream } from '@meowdeploy/database';
import {
  inspectArchive,
  type ArchiveEntrySummary,
  type SymlinkPolicy,
} from '@meowdeploy/git-provider';
import { constantTimeEqual } from '@meowdeploy/security';
import {
  ArchiveSecurityError,
  assertPathWithinBase,
  PathSecurityError,
} from '@meowdeploy/shared';

const BLOCK_SIZE = 512;
const DEFAULT_MAX_ENTRIES = 100_000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_MAX_COMPRESSION_RATIO = 200;
const MAX_USTAR_SIZE = 0o77777777777; // ~8 GiB

export interface CreateTarGzOptions {
  symlinkPolicy?: SymlinkPolicy;
  excludeRelativePaths?: readonly string[];
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  compressionLevel?: number;
}

export interface ArchivedFileEntry {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface CreateTarGzResult {
  path: string;
  sizeBytes: number;
  sha256: string;
  entryCount: number;
  totalSourceBytes: number;
  files: ArchivedFileEntry[];
}

export interface VerifyTarGzOptions {
  expectedSha256?: string;
  symlinkPolicy?: SymlinkPolicy;
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxCompressionRatio?: number;
}

export interface VerifyTarGzResult {
  ok: boolean;
  path: string;
  sizeBytes: number;
  sha256: string;
  entryCount: number;
  totalUncompressedBytes: number;
  entries: ArchiveEntrySummary[];
  errors: string[];
}

function sanitizeMode(rawMode: number, isDir: boolean): number {
  const safe = rawMode & 0o0755;
  return isDir ? safe | 0o0700 : safe | 0o0400 | 0o0200;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const clamped = Math.max(0, Math.floor(value));
  const octal = clamped.toString(8).padStart(length - 1, '0');
  const encoded = `${octal.slice(-(length - 1))}\0`;
  buf.write(encoded, offset, length, 'ascii');
}

function writeHeaderChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    sum += header[i]!;
  }
  const checksum = `${sum.toString(8).padStart(6, '0')}\0 `;
  header.write(checksum, 148, 8, 'ascii');
}

function buildPaxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(payload, 'utf8') + 1;
  while (true) {
    const candidate = `${len}${payload}`;
    const actual = Buffer.byteLength(candidate, 'utf8');
    if (actual === len) {
      return Buffer.from(candidate, 'utf8');
    }
    len = actual;
  }
}

function buildUstarHeader(input: {
  name: string;
  mode: number;
  size: number;
  mtimeSeconds: number;
  typeflag: '0' | '2' | '5' | 'x';
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const nameBuf = Buffer.from(input.name, 'utf8');
  if (nameBuf.length <= 100) {
    nameBuf.copy(header, 0);
  } else {
    nameBuf.subarray(0, 100).copy(header, 0);
  }

  writeOctal(header, 100, 8, input.mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, input.size > MAX_USTAR_SIZE ? 0 : input.size);
  writeOctal(header, 136, 12, Math.max(0, Math.floor(input.mtimeSeconds)));
  header.write(input.typeflag, 156, 1, 'ascii');

  if (input.linkname) {
    const linkBuf = Buffer.from(input.linkname, 'utf8');
    linkBuf.subarray(0, 100).copy(header, 157);
  }

  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  writeHeaderChecksum(header);
  return header;
}

async function writeChunk(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  if (!stream.write(chunk)) {
    await once(stream, 'drain');
  }
}

async function writePadding(stream: NodeJS.WritableStream, size: number): Promise<void> {
  const rem = size % BLOCK_SIZE;
  if (rem === 0) return;
  await writeChunk(stream, Buffer.alloc(BLOCK_SIZE - rem, 0));
}

async function writePaxIfNeeded(
  stream: NodeJS.WritableStream,
  input: {
    name: string;
    linkname?: string;
    size: number;
    mtimeSeconds: number;
  },
): Promise<{ shortName: string; shortLinkname?: string }> {
  const records: Buffer[] = [];
  const nameBytes = Buffer.byteLength(input.name, 'utf8');
  if (nameBytes > 100) {
    records.push(buildPaxRecord('path', input.name));
  }
  if (input.linkname && Buffer.byteLength(input.linkname, 'utf8') > 100) {
    records.push(buildPaxRecord('linkpath', input.linkname));
  }
  if (input.size > MAX_USTAR_SIZE) {
    records.push(buildPaxRecord('size', String(input.size)));
  }

  if (records.length > 0) {
    const paxData = Buffer.concat(records);
    const paxHeader = buildUstarHeader({
      name: `PaxHeaders/${crypto.randomBytes(4).toString('hex')}`,
      mode: 0o600,
      size: paxData.length,
      mtimeSeconds: input.mtimeSeconds,
      typeflag: 'x',
    });
    await writeChunk(stream, paxHeader);
    await writeChunk(stream, paxData);
    await writePadding(stream, paxData.length);
  }

  const shortName =
    nameBytes <= 100
      ? input.name
      : Buffer.from(input.name, 'utf8').subarray(0, 96).toString('utf8');
  const shortLinkname =
    input.linkname === undefined
      ? undefined
      : Buffer.byteLength(input.linkname, 'utf8') <= 100
        ? input.linkname
        : Buffer.from(input.linkname, 'utf8').subarray(0, 96).toString('utf8');

  return {
    shortName,
    ...(shortLinkname !== undefined ? { shortLinkname } : {}),
  };
}

function shouldExclude(relPosix: string, excludeSet: readonly string[]): boolean {
  for (const prefix of excludeSet) {
    const clean = prefix.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    if (relPosix === clean || relPosix.startsWith(`${clean}/`)) {
      return true;
    }
  }
  return false;
}

function validateContainedSymlink(
  sourceRoot: string,
  entryRelPosix: string,
  rawTarget: string,
  symlinkPolicy: SymlinkPolicy,
): string {
  if (symlinkPolicy === 'reject') {
    throw new ArchiveSecurityError(
      `Refusing to archive symlink '${entryRelPosix}' under reject symlink policy.`,
    );
  }
  if (!rawTarget || rawTarget.includes('\0') || rawTarget.includes('\\')) {
    throw new ArchiveSecurityError(`Unsafe symlink target in '${entryRelPosix}'.`);
  }
  if (path.isAbsolute(rawTarget) || /^[A-Za-z]:/.test(rawTarget)) {
    throw new ArchiveSecurityError(
      `Absolute symlink target rejected while archiving '${entryRelPosix}'.`,
    );
  }
  const entryDir = path.dirname(path.resolve(sourceRoot, entryRelPosix));
  const resolved = path.resolve(entryDir, rawTarget);
  const rel = path.relative(sourceRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ArchiveSecurityError(
      `Symlink '${entryRelPosix}' escapes backup source directory.`,
    );
  }
  if (fs.existsSync(resolved)) {
    const realRoot = fs.realpathSync(sourceRoot);
    const realTarget = fs.realpathSync(resolved);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new ArchiveSecurityError(
        `Symlink '${entryRelPosix}' resolves outside backup source directory.`,
      );
    }
  }
  return rawTarget;
}

/**
 * Pure-Node streaming POSIX/USTAR tar.gz archive writer with PAX long-path support,
 * symlink escape rejection, mode sanitization, bounded limits, and atomic 0600 output.
 */
export async function createSafeTarGzArchive(
  sourceDir: string,
  destinationPath: string,
  allowedBaseDir: string,
  options: CreateTarGzOptions = {},
): Promise<CreateTarGzResult> {
  const resolvedSource = path.resolve(sourceDir);
  const sourceStat = fs.lstatSync(resolvedSource);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new PathSecurityError(`Backup source must be a real directory: ${resolvedSource}`);
  }

  const safeDest = assertPathWithinBase(allowedBaseDir, destinationPath);
  const destDir = path.dirname(safeDest);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });

  const symlinkPolicy = options.symlinkPolicy ?? 'reject';
  const excludePaths = options.excludeRelativePaths ?? [];
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const tempPath = assertPathWithinBase(
    allowedBaseDir,
    path.join(destDir, `.${path.basename(safeDest)}.tmp-${crypto.randomBytes(8).toString('hex')}`),
  );

  const output = fs.createWriteStream(tempPath, { mode: 0o600 });
  const gzip = zlib.createGzip({ level: options.compressionLevel ?? 6 });
  const shaHash = crypto.createHash('sha256');
  let compressedBytes = 0;

  gzip.on('data', (chunk: Buffer) => {
    compressedBytes += chunk.length;
    shaHash.update(chunk);
  });

  const pipeDone = new Promise<void>((resolve, reject) => {
    output.on('error', reject);
    gzip.on('error', reject);
    output.on('finish', resolve);
  });
  gzip.pipe(output);

  let entryCount = 0;
  let totalSourceBytes = 0;
  const archivedFiles: ArchivedFileEntry[] = [];

  const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
    const names = fs.readdirSync(dirPath).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (name.includes('\0') || name.includes('\\')) {
        throw new ArchiveSecurityError(`Unsafe filename in backup source: '${name}'.`);
      }
      const fullPath = path.join(dirPath, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (shouldExclude(relPosix, excludePaths)) {
        continue;
      }

      const lstat = fs.lstatSync(fullPath);
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw new ArchiveSecurityError(
          `Archive entry limit exceeded (max ${maxEntries}).`,
        );
      }

      const mtimeSeconds = Math.floor(lstat.mtimeMs / 1000);

      if (lstat.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(fullPath);
        const safeTarget = validateContainedSymlink(
          resolvedSource,
          relPosix,
          rawTarget,
          symlinkPolicy,
        );
        const { shortName, shortLinkname } = await writePaxIfNeeded(gzip, {
          name: relPosix,
          linkname: safeTarget,
          size: 0,
          mtimeSeconds,
        });
        await writeChunk(
          gzip,
          buildUstarHeader({
            name: shortName,
            mode: 0o777,
            size: 0,
            mtimeSeconds,
            typeflag: '2',
            ...(shortLinkname !== undefined ? { linkname: shortLinkname } : {}),
          }),
        );
        continue;
      }

      if (lstat.isDirectory()) {
        const dirEntryName = `${relPosix}/`;
        const { shortName } = await writePaxIfNeeded(gzip, {
          name: dirEntryName,
          size: 0,
          mtimeSeconds,
        });
        await writeChunk(
          gzip,
          buildUstarHeader({
            name: shortName,
            mode: sanitizeMode(lstat.mode, true),
            size: 0,
            mtimeSeconds,
            typeflag: '5',
          }),
        );
        await walk(fullPath, relPosix);
        continue;
      }

      if (!lstat.isFile()) {
        // Skip sockets, FIFOs, and device nodes rather than blocking or failing.
        entryCount -= 1;
        continue;
      }

      if (lstat.size > maxFileBytes) {
        throw new ArchiveSecurityError(
          `File '${relPosix}' (${lstat.size} bytes) exceeds max file limit (${maxFileBytes}).`,
        );
      }
      totalSourceBytes += lstat.size;
      if (totalSourceBytes > maxTotalBytes) {
        throw new ArchiveSecurityError(
          `Archive source size exceeded max total limit (${maxTotalBytes} bytes).`,
        );
      }

      const { shortName } = await writePaxIfNeeded(gzip, {
        name: relPosix,
        size: lstat.size,
        mtimeSeconds,
      });
      await writeChunk(
        gzip,
        buildUstarHeader({
          name: shortName,
          mode: sanitizeMode(lstat.mode, false),
          size: lstat.size,
          mtimeSeconds,
          typeflag: '0',
        }),
      );

      const fileHash = crypto.createHash('sha256');
      let writtenForFile = 0;
      const fd = fs.openSync(fullPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(64 * 1024);
        while (writtenForFile < lstat.size) {
          const toRead = Math.min(buf.length, lstat.size - writtenForFile);
          const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
          if (bytesRead === 0) {
            throw new Error(`File '${relPosix}' changed size while creating backup archive.`);
          }
          const slice = buf.subarray(0, bytesRead);
          fileHash.update(slice);
          await writeChunk(gzip, slice);
          writtenForFile += bytesRead;
        }
      } finally {
        fs.closeSync(fd);
      }

      await writePadding(gzip, writtenForFile);
      archivedFiles.push({
        path: relPosix,
        sizeBytes: writtenForFile,
        sha256: fileHash.digest('hex'),
      });
    }
  };

  try {
    await walk(resolvedSource, '');
    // Two 512-byte zero blocks terminate a POSIX tar archive.
    await writeChunk(gzip, Buffer.alloc(BLOCK_SIZE * 2, 0));
    gzip.end();
    await pipeDone;

    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, safeDest);
    fs.chmodSync(safeDest, 0o600);

    return {
      path: safeDest,
      sizeBytes: compressedBytes,
      sha256: shaHash.digest('hex'),
      entryCount,
      totalSourceBytes,
      files: archivedFiles,
    };
  } catch (err) {
    // Suppress secondary stream-destroy errors (e.g., ENOENT if open was still pending)
    // and wait for the output handle to close before cleaning up the temp file.
    pipeDone.catch(() => undefined);
    const closed = output.closed
      ? Promise.resolve()
      : once(output, 'close').catch(() => undefined);
    gzip.destroy();
    output.destroy();
    await closed;
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

/**
 * Verifies a tar.gz backup archive's file safety, SHA-256 digest, tar headers,
 * path containment, and decompression bounds without extracting to disk.
 */
export async function verifyTarGzArchive(
  archivePath: string,
  allowedBaseDir: string,
  options: VerifyTarGzOptions = {},
): Promise<VerifyTarGzResult> {
  const safePath = assertPathWithinBase(allowedBaseDir, archivePath);
  const errors: string[] = [];

  if (!fs.existsSync(safePath)) {
    return {
      ok: false,
      path: safePath,
      sizeBytes: 0,
      sha256: '',
      entryCount: 0,
      totalUncompressedBytes: 0,
      entries: [],
      errors: [`Archive file does not exist: ${safePath}`],
    };
  }

  const lstat = fs.lstatSync(safePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      path: safePath,
      sizeBytes: 0,
      sha256: '',
      entryCount: 0,
      totalUncompressedBytes: 0,
      entries: [],
      errors: ['Archive path must be a regular non-symlink file.'],
    };
  }

  const sha256 = await sha256FileStream(safePath);
  if (options.expectedSha256 && !constantTimeEqual(sha256, options.expectedSha256.toLowerCase())) {
    errors.push(
      `SHA-256 mismatch: expected ${options.expectedSha256.slice(0, 16)}..., got ${sha256.slice(0, 16)}...`,
    );
  }

  let entries: ArchiveEntrySummary[] = [];
  let totalUncompressedBytes = 0;

  try {
    const inspected = await inspectArchive(safePath, {
      format: 'tar.gz',
      symlinkPolicy: options.symlinkPolicy ?? 'contained_only',
      maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
      maxCompressionRatio: options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
    });
    entries = inspected.entries;
    for (const entry of entries) {
      if (entry.type === 'file') {
        totalUncompressedBytes += entry.size;
      }
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return {
    ok: errors.length === 0,
    path: safePath,
    sizeBytes: lstat.size,
    sha256,
    entryCount: entries.length,
    totalUncompressedBytes,
    entries,
    errors,
  };
}
