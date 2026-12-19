import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, Writable } from 'node:stream';
import zlib from 'node:zlib';
import {
  ArchiveSecurityError,
  assertPathWithinBase,
  buildSanitizedEnv,
} from '@meowdeploy/shared';

export type ArchiveFormat = 'tar' | 'tar.gz' | 'tar.xz' | 'zip';
export type SymlinkPolicy = 'reject' | 'contained_only';

export interface SafeArchiveOptions {
  format?: ArchiveFormat;
  stripComponents?: number;
  symlinkPolicy?: SymlinkPolicy;
  allowDuplicateEntries?: boolean;
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxCompressionRatio?: number;
  timeoutMs?: number;
}

export interface ArchiveEntrySummary {
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
  mode: number;
  linkTarget?: string;
}

export interface ArchiveExtractionResult {
  format: ArchiveFormat;
  filesExtracted: number;
  dirsCreated: number;
  symlinksCreated: number;
  totalBytesWritten: number;
}

const DEFAULT_MAX_ENTRIES = 50_000;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const DEFAULT_TIMEOUT_MS = 120_000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, buf: Buffer): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function detectArchiveFormat(filePath: string): ArchiveFormat {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar')) return 'tar';
  throw new ArchiveSecurityError(
    `Unsupported archive format for '${path.basename(filePath)}'. Supported: .tar, .tar.gz, .tgz, .tar.xz, .txz, .zip.`,
  );
}

function sanitizeArchiveMode(rawMode: number, isDir: boolean): number {
  // Strip setuid (0o4000), setgid (0o2000), sticky (0o1000), and world-write (0o0002).
  const safe = rawMode & 0o0755;
  if (isDir) {
    return safe | 0o0700;
  }
  return safe | 0o0400 | 0o0200;
}

function normalizeAndValidateEntryPath(
  rawEntryPath: string,
  stripComponents: number,
  destDir: string,
): string | null {
  if (rawEntryPath.includes('\0')) {
    throw new ArchiveSecurityError('Archive entry path contains a null byte.');
  }
  if (rawEntryPath.includes('\\')) {
    throw new ArchiveSecurityError('Archive entry path contains forbidden backslash characters.');
  }
  if (rawEntryPath.startsWith('/') || /^[A-Za-z]:/.test(rawEntryPath)) {
    throw new ArchiveSecurityError(
      `Archive entry path must be relative: '${rawEntryPath}'.`,
    );
  }

  const parts = rawEntryPath.split('/');
  const cleaned: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw new ArchiveSecurityError(
        `Archive entry attempts directory traversal: '${rawEntryPath}'.`,
      );
    }
    cleaned.push(part);
  }

  if (cleaned.length <= stripComponents) {
    return null;
  }

  const stripped = cleaned.slice(stripComponents);
  const relPath = stripped.join('/');
  if (!relPath || relPath === '.') return null;

  const targetPath = path.resolve(destDir, relPath);
  const relFromDest = path.relative(destDir, targetPath);
  if (relFromDest.startsWith('..') || path.isAbsolute(relFromDest) || relFromDest === '') {
    throw new ArchiveSecurityError(
      `Archive entry escapes extraction directory: '${rawEntryPath}'.`,
    );
  }

  return relPath;
}

function assertNoSymlinkAncestors(destDir: string, relPath: string): void {
  const parts = relPath.split('/');
  let current = destDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]!);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new ArchiveSecurityError(
          `Refusing to write through symlinked directory '${parts.slice(0, i + 1).join('/')}'.`,
        );
      }
      if (!stat.isDirectory()) {
        throw new ArchiveSecurityError(
          `Archive parent path '${parts.slice(0, i + 1).join('/')}' is not a directory.`,
        );
      }
    } catch (err) {
      if (err instanceof ArchiveSecurityError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        fs.mkdirSync(current, { mode: 0o700 });
      } else {
        throw err;
      }
    }
  }
}

function validateRelativeSymlinkTarget(
  destDir: string,
  entryRelPath: string,
  rawTarget: string,
): string {
  if (!rawTarget || rawTarget.includes('\0')) {
    throw new ArchiveSecurityError('Archive symlink target is empty or contains null bytes.');
  }
  if (rawTarget.startsWith('/') || /^[A-Za-z]:/.test(rawTarget)) {
    throw new ArchiveSecurityError(
      `Absolute symlink target rejected in archive entry '${entryRelPath}'.`,
    );
  }
  if (rawTarget.includes('\\')) {
    throw new ArchiveSecurityError(
      `Backslash symlink target rejected in archive entry '${entryRelPath}'.`,
    );
  }
  const entryDir = path.dirname(path.resolve(destDir, entryRelPath));
  const resolvedTarget = path.resolve(entryDir, rawTarget);
  const rel = path.relative(destDir, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ArchiveSecurityError(
      `Symlink '${entryRelPath}' escapes extraction directory.`,
    );
  }
  return rawTarget;
}

function verifyExtractedSymlinks(destDir: string, createdSymlinks: string[]): void {
  const realRoot = fs.realpathSync(destDir);
  for (const relPath of createdSymlinks) {
    const linkPath = path.join(destDir, relPath);
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) continue;
    const rawTarget = fs.readlinkSync(linkPath);
    validateRelativeSymlinkTarget(destDir, relPath, rawTarget);
    // If target already exists, verify its canonical path also stays within realRoot.
    const candidate = path.resolve(path.dirname(linkPath), rawTarget);
    if (fs.existsSync(candidate)) {
      const realTarget = fs.realpathSync(candidate);
      const rel = path.relative(realRoot, realTarget);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new ArchiveSecurityError(
          `Symlink '${relPath}' resolves outside extraction directory.`,
        );
      }
    }
  }
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const slice = buf.subarray(start, start + len);
  // Support GNU base-256 binary encoding for large file sizes.
  if (slice.length > 0 && (slice[0]! & 0x80) !== 0) {
    let val = slice[0]! & 0x7f;
    for (let i = 1; i < slice.length; i += 1) {
      val = val * 256 + slice[i]!;
    }
    return val;
  }
  const str = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ArchiveSecurityError(`Invalid octal field in tar header: '${str}'.`);
  }
  return parsed;
}

function parseHeaderString(buf: Buffer, start: number, len: number): string {
  const end = buf.indexOf(0, start);
  const limit = end === -1 || end > start + len ? start + len : end;
  return buf.subarray(start, limit).toString('utf8');
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = data.subarray(offset, spaceIdx).toString('ascii');
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isInteger(recLen) || recLen <= spaceIdx - offset + 1 || offset + recLen > data.length) {
      break;
    }
    const record = data.subarray(spaceIdx + 1, offset + recLen).toString('utf8').replace(/\n$/, '');
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    offset += recLen;
  }
  return out;
}

interface TarProcessorOptions {
  destDir: string | null;
  stripComponents: number;
  symlinkPolicy: SymlinkPolicy;
  allowDuplicateEntries: boolean;
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  compressedSize: number;
  maxCompressionRatio: number;
  isCompressed: boolean;
}

class SafeTarWritable extends Writable {
  private buffer: Buffer = Buffer.alloc(0);
  private state: 'header' | 'data' | 'padding' = 'header';
  private bytesRemaining = 0;
  private paddingRemaining = 0;
  private currentHeader: {
    name: string;
    mode: number;
    size: number;
    typeFlag: string;
    linkName: string;
    relPath: string | null;
  } | null = null;
  private activeFd: number | null = null;
  private activeDataChunks: Buffer[] = [];
  private paxGlobal: Record<string, string> = {};
  private paxNext: Record<string, string> = {};
  private gnuLongName: string | null = null;
  private gnuLongLink: string | null = null;
  private consecutiveZeroBlocks = 0;
  private seenFiles = new Set<string>();
  public readonly entries: ArchiveEntrySummary[] = [];
  public readonly createdSymlinks: string[] = [];
  public filesExtracted = 0;
  public dirsCreated = 0;
  public symlinksCreated = 0;
  public totalBytesWritten = 0;
  private totalStreamBytes = 0;
  private entryCount = 0;

  constructor(private readonly opts: TarProcessorOptions) {
    super();
  }

  public override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      this.totalStreamBytes += chunk.byteLength;
      if (
        this.opts.isCompressed &&
        this.totalStreamBytes > 1024 * 1024 &&
        this.opts.compressedSize > 0 &&
        this.totalStreamBytes / this.opts.compressedSize > this.opts.maxCompressionRatio
      ) {
        throw new ArchiveSecurityError(
          `Archive exceeds maximum compression ratio (${this.opts.maxCompressionRatio}x).`,
        );
      }

      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.processBuffer();
      callback();
    } catch (err) {
      this.cleanupFd();
      callback(err instanceof Error ? err : new Error(String(err)));
    }
  }

  public override _final(callback: (error?: Error | null) => void): void {
    try {
      this.cleanupFd();
      if (this.state === 'data' && this.bytesRemaining > 0) {
        throw new ArchiveSecurityError('Archive is truncated (unexpected EOF inside file entry).');
      }
      if (this.opts.destDir && this.createdSymlinks.length > 0) {
        verifyExtractedSymlinks(this.opts.destDir, this.createdSymlinks);
      }
      callback();
    } catch (err) {
      callback(err instanceof Error ? err : new Error(String(err)));
    }
  }

  public override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.cleanupFd();
    callback(error);
  }

  private cleanupFd(): void {
    if (this.activeFd !== null) {
      try {
        fs.closeSync(this.activeFd);
      } catch {
        // Ignore close error.
      }
      this.activeFd = null;
    }
  }

  private processBuffer(): void {
    while (true) {
      if (this.state === 'header') {
        if (this.buffer.length < 512) return;
        const block = this.buffer.subarray(0, 512);
        this.buffer = this.buffer.subarray(512);

        if (block.every((b) => b === 0)) {
          this.consecutiveZeroBlocks += 1;
          continue;
        }
        this.consecutiveZeroBlocks = 0;
        this.handleHeader(block);
        continue;
      }

      if (this.state === 'data') {
        if (this.bytesRemaining === 0) {
          this.finishEntry();
          continue;
        }
        if (this.buffer.length === 0) return;
        const take = Math.min(this.bytesRemaining, this.buffer.length);
        const slice = this.buffer.subarray(0, take);
        this.buffer = this.buffer.subarray(take);
        this.bytesRemaining -= take;

        const hdr = this.currentHeader!;
        if (hdr.typeFlag === 'x' || hdr.typeFlag === 'g' || hdr.typeFlag === 'L' || hdr.typeFlag === 'K') {
          this.activeDataChunks.push(Buffer.from(slice));
        } else if (this.activeFd !== null) {
          fs.writeSync(this.activeFd, slice);
          this.totalBytesWritten += slice.byteLength;
        } else {
          this.totalBytesWritten += slice.byteLength;
        }

        if (this.bytesRemaining === 0) {
          this.finishEntry();
        }
        continue;
      }

      if (this.state === 'padding') {
        if (this.paddingRemaining === 0) {
          this.state = 'header';
          continue;
        }
        if (this.buffer.length < this.paddingRemaining) {
          this.paddingRemaining -= this.buffer.length;
          this.buffer = Buffer.alloc(0);
          return;
        }
        this.buffer = this.buffer.subarray(this.paddingRemaining);
        this.paddingRemaining = 0;
        this.state = 'header';
      }
    }
  }

  private handleHeader(block: Buffer): void {
    // Verify USTAR/tar header checksum.
    const storedChecksum = parseOctal(block, 148, 8);
    let unsignedSum = 0;
    for (let i = 0; i < 512; i += 1) {
      unsignedSum += i >= 148 && i < 156 ? 32 : block[i]!;
    }
    if (unsignedSum !== storedChecksum) {
      throw new ArchiveSecurityError('Invalid tar header checksum (corrupted archive).');
    }

    const baseName = parseHeaderString(block, 0, 100);
    const mode = parseOctal(block, 100, 8);
    const rawSize = parseOctal(block, 124, 12);
    const typeFlagByte = block[156]!;
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);
    const baseLinkName = parseHeaderString(block, 157, 100);
    const magic = parseHeaderString(block, 257, 6);
    const prefix = magic.startsWith('ustar') ? parseHeaderString(block, 345, 155) : '';

    const mergedPax = { ...this.paxGlobal, ...this.paxNext };
    const isMetaEntry = typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K';

    let name = prefix ? `${prefix}/${baseName}` : baseName;
    let linkName = baseLinkName;
    let size = rawSize;

    if (!isMetaEntry) {
      if (this.gnuLongName !== null) name = this.gnuLongName;
      if (this.gnuLongLink !== null) linkName = this.gnuLongLink;
      if (mergedPax.path) name = mergedPax.path;
      if (mergedPax.linkpath) linkName = mergedPax.linkpath;
      if (mergedPax.size) {
        const paxSize = Number.parseInt(mergedPax.size, 10);
        if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
          throw new ArchiveSecurityError('Invalid PAX size metadata in archive.');
        }
        size = paxSize;
      }
      this.paxNext = {};
      this.gnuLongName = null;
      this.gnuLongLink = null;
    }

    if (size > this.opts.maxFileBytes) {
      throw new ArchiveSecurityError(
        `Archive entry '${name}' exceeds maximum file size (${this.opts.maxFileBytes} bytes).`,
      );
    }

    this.paddingRemaining = (512 - (size % 512)) % 512;
    this.bytesRemaining = size;

    if (isMetaEntry) {
      if (size > 1024 * 1024) {
        throw new ArchiveSecurityError('Archive metadata header exceeds safety limit.');
      }
      this.currentHeader = { name, mode, size, typeFlag, linkName, relPath: null };
      this.activeDataChunks = [];
      this.state = 'data';
      return;
    }

    this.entryCount += 1;
    if (this.entryCount > this.opts.maxEntries) {
      throw new ArchiveSecurityError(
        `Archive exceeds maximum entry count (${this.opts.maxEntries}).`,
      );
    }

    if (this.totalBytesWritten + size > this.opts.maxTotalBytes) {
      throw new ArchiveSecurityError(
        `Archive exceeds maximum extracted size (${this.opts.maxTotalBytes} bytes).`,
      );
    }

    // Reject hardlinks (1), char devices (3), block devices (4), FIFOs (6), and unknown types.
    if (typeFlag !== '0' && typeFlag !== '5' && typeFlag !== '2') {
      throw new ArchiveSecurityError(
        `Disallowed archive entry type '${typeFlag}' for '${name}'.`,
      );
    }

    const virtualDest = this.opts.destDir ?? '/__inspect__';
    const relPath = normalizeAndValidateEntryPath(name, this.opts.stripComponents, virtualDest);
    this.currentHeader = { name, mode, size, typeFlag, linkName, relPath };

    if (!relPath) {
      this.state = size > 0 ? 'data' : 'padding';
      return;
    }

    if (typeFlag === '5') {
      this.entries.push({ path: relPath, type: 'directory', size: 0, mode: sanitizeArchiveMode(mode, true) });
      if (this.opts.destDir) {
        assertNoSymlinkAncestors(this.opts.destDir, relPath);
        const dirPath = path.join(this.opts.destDir, relPath);
        if (fs.existsSync(dirPath) && fs.lstatSync(dirPath).isSymbolicLink()) {
          throw new ArchiveSecurityError(`Refusing to overwrite symlink with directory '${relPath}'.`);
        }
        fs.mkdirSync(dirPath, { recursive: true, mode: sanitizeArchiveMode(mode, true) });
        this.dirsCreated += 1;
      }
      this.state = size > 0 ? 'data' : 'padding';
      return;
    }

    if (typeFlag === '2') {
      if (this.opts.symlinkPolicy === 'reject') {
        throw new ArchiveSecurityError(
          `Symlinks are not allowed in this archive: '${relPath}'.`,
        );
      }
      const safeTarget = validateRelativeSymlinkTarget(virtualDest, relPath, linkName);
      this.entries.push({
        path: relPath,
        type: 'symlink',
        size: 0,
        mode: 0o777,
        linkTarget: safeTarget,
      });
      if (this.opts.destDir) {
        assertNoSymlinkAncestors(this.opts.destDir, relPath);
        const linkPath = path.join(this.opts.destDir, relPath);
        if (fs.existsSync(linkPath) || this.seenFiles.has(relPath)) {
          if (!this.opts.allowDuplicateEntries) {
            throw new ArchiveSecurityError(`Duplicate archive entry '${relPath}' is not allowed.`);
          }
          fs.rmSync(linkPath, { force: true });
        }
        fs.symlinkSync(safeTarget, linkPath);
        this.seenFiles.add(relPath);
        this.createdSymlinks.push(relPath);
        this.symlinksCreated += 1;
      }
      this.state = size > 0 ? 'data' : 'padding';
      return;
    }

    // Regular file ('0')
    if (this.seenFiles.has(relPath) && !this.opts.allowDuplicateEntries) {
      throw new ArchiveSecurityError(`Duplicate archive entry '${relPath}' is not allowed.`);
    }
    this.seenFiles.add(relPath);
    const safeMode = sanitizeArchiveMode(mode, false);
    this.entries.push({ path: relPath, type: 'file', size, mode: safeMode });

    if (this.opts.destDir) {
      assertNoSymlinkAncestors(this.opts.destDir, relPath);
      const targetPath = path.join(this.opts.destDir, relPath);
      try {
        const existing = fs.lstatSync(targetPath);
        if (existing.isSymbolicLink() || existing.isDirectory()) {
          throw new ArchiveSecurityError(`Cannot overwrite existing non-file at '${relPath}'.`);
        }
        if (!this.opts.allowDuplicateEntries) {
          throw new ArchiveSecurityError(`Duplicate archive entry '${relPath}' is not allowed.`);
        }
      } catch (err) {
        if (err instanceof ArchiveSecurityError) throw err;
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
      this.activeFd = fs.openSync(targetPath, flags, safeMode);
      fs.fchmodSync(this.activeFd, safeMode);
      this.filesExtracted += 1;
    }

    this.state = 'data';
  }

  private finishEntry(): void {
    const hdr = this.currentHeader!;
    if (hdr.typeFlag === 'x' || hdr.typeFlag === 'g' || hdr.typeFlag === 'L' || hdr.typeFlag === 'K') {
      const payload = Buffer.concat(this.activeDataChunks);
      this.activeDataChunks = [];
      if (hdr.typeFlag === 'x') {
        Object.assign(this.paxNext, parsePaxRecords(payload));
      } else if (hdr.typeFlag === 'g') {
        Object.assign(this.paxGlobal, parsePaxRecords(payload));
      } else if (hdr.typeFlag === 'L') {
        this.gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      } else if (hdr.typeFlag === 'K') {
        this.gnuLongLink = payload.toString('utf8').replace(/\0+$/, '');
      }
    } else {
      this.cleanupFd();
    }
    this.state = 'padding';
  }
}

async function processTarArchive(
  archivePath: string,
  format: 'tar' | 'tar.gz' | 'tar.xz',
  opts: TarProcessorOptions,
  timeoutMs: number,
): Promise<{
  entries: ArchiveEntrySummary[];
  filesExtracted: number;
  dirsCreated: number;
  symlinksCreated: number;
  totalBytesWritten: number;
}> {
  const tarSink = new SafeTarWritable(opts);
  const readStream = fs.createReadStream(archivePath);

  if (format === 'tar') {
    await pipeline(readStream, tarSink);
  } else if (format === 'tar.gz') {
    const gunzip = zlib.createGunzip();
    let seenBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seenBytes += chunk.byteLength;
        if (seenBytes > opts.maxTotalBytes + 64 * 1024 * 1024) {
          cb(new ArchiveSecurityError('Decompressed tar.gz stream exceeded safety limit.'));
          return;
        }
        cb(null, chunk);
      },
    });
    await pipeline(readStream, gunzip, limiter, tarSink);
  } else {
    // .tar.xz: stream through system xz -dc with shell: false, timeout, and strict byte cap.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const xz = spawn('xz', ['-dc', '--', archivePath], {
        shell: false,
        env: buildSanitizedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderrBuf = '';
      xz.stderr.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.toString('utf8');
        }
      });

      const onAbort = () => {
        xz.kill('SIGKILL');
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });

      let seenBytes = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          seenBytes += chunk.byteLength;
          if (seenBytes > opts.maxTotalBytes + 64 * 1024 * 1024) {
            xz.kill('SIGKILL');
            cb(new ArchiveSecurityError('Decompressed tar.xz stream exceeded safety limit.'));
            return;
          }
          cb(null, chunk);
        },
      });

      const exitPromise = new Promise<number | null>((resolve, reject) => {
        xz.once('error', reject);
        xz.once('close', (code) => resolve(code));
      });

      try {
        await pipeline(xz.stdout, limiter, tarSink);
      } catch (err) {
        xz.kill('SIGKILL');
        await exitPromise.catch(() => {});
        throw err;
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
      }

      const exitCode = await exitPromise;
      if (controller.signal.aborted) {
        throw new ArchiveSecurityError('Archive decompression timed out.');
      }
      if (exitCode !== 0) {
        throw new ArchiveSecurityError(
          `Failed to decompress .tar.xz archive (xz exit code ${exitCode}).`,
          stderrBuf.trim(),
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    entries: tarSink.entries,
    filesExtracted: tarSink.filesExtracted,
    dirsCreated: tarSink.dirsCreated,
    symlinksCreated: tarSink.symlinksCreated,
    totalBytesWritten: tarSink.totalBytesWritten,
  };
}

interface ZipCentralEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  externalAttrs: number;
  versionMadeBy: number;
}

function readZipCentralDirectory(fd: number, fileSize: number): ZipCentralEntry[] {
  const maxCommentLen = 65_535;
  const searchLen = Math.min(fileSize, 22 + maxCommentLen);
  if (searchLen < 22) {
    throw new ArchiveSecurityError('ZIP archive is too small to contain a central directory.');
  }

  const tailBuf = Buffer.alloc(searchLen);
  fs.readSync(fd, tailBuf, 0, searchLen, fileSize - searchLen);

  let eocdOffset = -1;
  for (let i = searchLen - 22; i >= 0; i -= 1) {
    if (tailBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new ArchiveSecurityError('Invalid ZIP archive (End of Central Directory not found).');
  }

  const totalEntries = tailBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = tailBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = tailBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    throw new ArchiveSecurityError('ZIP64 archives are not currently supported.');
  }
  if (cdOffset + cdSize > fileSize) {
    throw new ArchiveSecurityError('ZIP central directory extends beyond end of file.');
  }

  const cdBuf = Buffer.alloc(cdSize);
  fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

  const entries: ZipCentralEntry[] = [];
  let offset = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > cdBuf.length || cdBuf.readUInt32LE(offset) !== 0x02014b50) {
      throw new ArchiveSecurityError('Corrupted ZIP central directory entry.');
    }
    const versionMadeBy = cdBuf.readUInt16LE(offset + 4);
    const flags = cdBuf.readUInt16LE(offset + 8);
    const method = cdBuf.readUInt16LE(offset + 10);
    const crc32 = cdBuf.readUInt32LE(offset + 16);
    const compressedSize = cdBuf.readUInt32LE(offset + 20);
    const uncompressedSize = cdBuf.readUInt32LE(offset + 24);
    const nameLen = cdBuf.readUInt16LE(offset + 28);
    const extraLen = cdBuf.readUInt16LE(offset + 30);
    const commentLen = cdBuf.readUInt16LE(offset + 32);
    const externalAttrs = cdBuf.readUInt32LE(offset + 38);
    const localHeaderOffset = cdBuf.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    if (nameStart + nameLen + extraLen + commentLen > cdBuf.length) {
      throw new ArchiveSecurityError('Truncated ZIP central directory record.');
    }
    const name = cdBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    entries.push({
      name,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      externalAttrs,
      versionMadeBy,
    });
    offset = nameStart + nameLen + extraLen + commentLen;
  }

  return entries;
}

async function processZipArchive(
  archivePath: string,
  opts: TarProcessorOptions,
): Promise<{
  entries: ArchiveEntrySummary[];
  filesExtracted: number;
  dirsCreated: number;
  symlinksCreated: number;
  totalBytesWritten: number;
}> {
  const fd = fs.openSync(archivePath, 'r');
  const entries: ArchiveEntrySummary[] = [];
  const createdSymlinks: string[] = [];
  const seenFiles = new Set<string>();
  let filesExtracted = 0;
  let dirsCreated = 0;
  let symlinksCreated = 0;
  let totalBytesWritten = 0;

  try {
    const fileSize = fs.fstatSync(fd).size;
    const centralEntries = readZipCentralDirectory(fd, fileSize);
    if (centralEntries.length > opts.maxEntries) {
      throw new ArchiveSecurityError(
        `ZIP archive exceeds maximum entry count (${opts.maxEntries}).`,
      );
    }

    const virtualDest = opts.destDir ?? '/__inspect__';
    for (const entry of centralEntries) {
      if ((entry.flags & 0x0001) !== 0) {
        throw new ArchiveSecurityError('Encrypted ZIP entries are not supported.');
      }
      if (entry.uncompressedSize > opts.maxFileBytes) {
        throw new ArchiveSecurityError(
          `ZIP entry '${entry.name}' exceeds maximum file size (${opts.maxFileBytes} bytes).`,
        );
      }
      if (totalBytesWritten + entry.uncompressedSize > opts.maxTotalBytes) {
        throw new ArchiveSecurityError(
          `ZIP archive exceeds maximum extracted size (${opts.maxTotalBytes} bytes).`,
        );
      }
      if (
        entry.uncompressedSize > 1024 * 1024 &&
        entry.compressedSize > 0 &&
        entry.uncompressedSize / entry.compressedSize > opts.maxCompressionRatio
      ) {
        throw new ArchiveSecurityError(
          `ZIP entry '${entry.name}' exceeds maximum compression ratio (${opts.maxCompressionRatio}x).`,
        );
      }

      const unixAttrs = (entry.externalAttrs >>> 16) & 0xffff;
      const madeByUnix = (entry.versionMadeBy >>> 8) === 3;
      const fileType = madeByUnix ? unixAttrs & 0o170000 : 0;
      const isSymlink = fileType === 0o120000;
      const isDir = entry.name.endsWith('/') || fileType === 0o040000;
      const isSpecial = madeByUnix && fileType !== 0 && fileType !== 0o100000 && !isDir && !isSymlink;

      if (isSpecial) {
        throw new ArchiveSecurityError(`Disallowed special file type in ZIP entry '${entry.name}'.`);
      }

      const relPath = normalizeAndValidateEntryPath(entry.name, opts.stripComponents, virtualDest);
      if (!relPath) continue;

      if (isDir) {
        const mode = sanitizeArchiveMode(madeByUnix ? unixAttrs & 0o7777 : 0o755, true);
        entries.push({ path: relPath, type: 'directory', size: 0, mode });
        if (opts.destDir) {
          assertNoSymlinkAncestors(opts.destDir, relPath);
          const dirPath = path.join(opts.destDir, relPath);
          fs.mkdirSync(dirPath, { recursive: true, mode });
          dirsCreated += 1;
        }
        continue;
      }

      if (entry.method !== 0 && entry.method !== 8) {
        throw new ArchiveSecurityError(
          `Unsupported ZIP compression method (${entry.method}) for '${entry.name}'.`,
        );
      }

      // Read local header to find exact data start.
      const lfh = Buffer.alloc(30);
      if (entry.localHeaderOffset + 30 > fileSize) {
        throw new ArchiveSecurityError(`Invalid local header offset for ZIP entry '${entry.name}'.`);
      }
      fs.readSync(fd, lfh, 0, 30, entry.localHeaderOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50) {
        throw new ArchiveSecurityError(`Corrupted local header for ZIP entry '${entry.name}'.`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataStart + entry.compressedSize > fileSize) {
        throw new ArchiveSecurityError(`ZIP entry '${entry.name}' data extends past end of file.`);
      }

      const rawData = Buffer.alloc(entry.compressedSize);
      fs.readSync(fd, rawData, 0, entry.compressedSize, dataStart);

      if (isSymlink) {
        if (opts.symlinkPolicy === 'reject') {
          throw new ArchiveSecurityError(`Symlinks are not allowed in this archive: '${relPath}'.`);
        }
        const targetBuf =
          entry.method === 0
            ? rawData
            : zlib.inflateRawSync(rawData, { maxOutputLength: 4096 });
        const linkTarget = validateRelativeSymlinkTarget(
          virtualDest,
          relPath,
          targetBuf.toString('utf8'),
        );
        entries.push({ path: relPath, type: 'symlink', size: 0, mode: 0o777, linkTarget });
        if (opts.destDir) {
          assertNoSymlinkAncestors(opts.destDir, relPath);
          const linkPath = path.join(opts.destDir, relPath);
          if (seenFiles.has(relPath) && !opts.allowDuplicateEntries) {
            throw new ArchiveSecurityError(`Duplicate archive entry '${relPath}' is not allowed.`);
          }
          fs.symlinkSync(linkTarget, linkPath);
          seenFiles.add(relPath);
          createdSymlinks.push(relPath);
          symlinksCreated += 1;
        }
        continue;
      }

      if (seenFiles.has(relPath) && !opts.allowDuplicateEntries) {
        throw new ArchiveSecurityError(`Duplicate archive entry '${relPath}' is not allowed.`);
      }
      seenFiles.add(relPath);

      const safeMode = sanitizeArchiveMode(madeByUnix ? unixAttrs & 0o7777 : 0o644, false);
      entries.push({ path: relPath, type: 'file', size: entry.uncompressedSize, mode: safeMode });

      if (!opts.destDir) {
        continue;
      }

      assertNoSymlinkAncestors(opts.destDir, relPath);
      const targetPath = path.join(opts.destDir, relPath);
      const outFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_TRUNC |
        (fs.constants.O_NOFOLLOW ?? 0);
      const outFd = fs.openSync(targetPath, outFlags, safeMode);
      let writtenForEntry = 0;
      let crc = 0;

      try {
        if (entry.method === 0) {
          if (rawData.byteLength > opts.maxFileBytes) {
            throw new ArchiveSecurityError(`ZIP entry '${relPath}' exceeded file size cap.`);
          }
          fs.writeSync(outFd, rawData);
          writtenForEntry = rawData.byteLength;
          crc = crc32Update(0, rawData);
        } else {
          const maxBytes = Math.min(opts.maxFileBytes, opts.maxTotalBytes - totalBytesWritten);
          const outStream = new Writable({
            write(chunk: Buffer, _enc, cb) {
              writtenForEntry += chunk.byteLength;
              if (writtenForEntry > maxBytes) {
                cb(new ArchiveSecurityError(`ZIP entry '${relPath}' exceeded decompressed size cap.`));
                return;
              }
              crc = crc32Update(crc, chunk);
              fs.writeSync(outFd, chunk);
              cb();
            },
          });
          const inflate = zlib.createInflateRaw();
          await pipeline(
            (async function* () {
              yield rawData;
            })(),
            inflate,
            outStream,
          );
        }
        fs.fchmodSync(outFd, safeMode);
      } finally {
        fs.closeSync(outFd);
      }

      if (crc !== entry.crc32) {
        fs.rmSync(targetPath, { force: true });
        throw new ArchiveSecurityError(`ZIP CRC-32 mismatch for entry '${relPath}'.`);
      }

      totalBytesWritten += writtenForEntry;
      filesExtracted += 1;
    }

    if (opts.destDir && createdSymlinks.length > 0) {
      verifyExtractedSymlinks(opts.destDir, createdSymlinks);
    }

    return { entries, filesExtracted, dirsCreated, symlinksCreated, totalBytesWritten };
  } finally {
    fs.closeSync(fd);
  }
}

export async function inspectArchive(
  archivePath: string,
  options: SafeArchiveOptions = {},
): Promise<{ format: ArchiveFormat; entries: ArchiveEntrySummary[] }> {
  const format = options.format ?? detectArchiveFormat(archivePath);
  const compressedSize = fs.statSync(archivePath).size;
  const opts: TarProcessorOptions = {
    destDir: null,
    stripComponents: options.stripComponents ?? 0,
    symlinkPolicy: options.symlinkPolicy ?? 'reject',
    allowDuplicateEntries: options.allowDuplicateEntries ?? false,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    compressedSize,
    maxCompressionRatio: options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
    isCompressed: format !== 'tar',
  };

  const result =
    format === 'zip'
      ? await processZipArchive(archivePath, opts)
      : await processTarArchive(archivePath, format, opts, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  return { format, entries: result.entries };
}

/**
 * Safely extracts an archive into `destDir` (contained within `allowedBaseDir`)
 * using a pure-Node entry-by-entry validator. Stages extraction and removes
 * partial output on any error.
 */
export async function extractArchiveSafely(
  archivePath: string,
  destDir: string,
  allowedBaseDir: string,
  options: SafeArchiveOptions = {},
): Promise<ArchiveExtractionResult> {
  const safeDest = assertPathWithinBase(allowedBaseDir, destDir);
  const format = options.format ?? detectArchiveFormat(archivePath);
  const compressedSize = fs.statSync(archivePath).size;

  const parentDir = path.dirname(safeDest);
  assertPathWithinBase(allowedBaseDir, parentDir);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  // Extract into an isolated sibling staging directory so failures leave destDir untouched.
  const stagingDir = fs.mkdtempSync(path.join(parentDir, '.md-extract-'));
  fs.chmodSync(stagingDir, 0o700);

  const opts: TarProcessorOptions = {
    destDir: stagingDir,
    stripComponents: options.stripComponents ?? 0,
    symlinkPolicy: options.symlinkPolicy ?? 'reject',
    allowDuplicateEntries: options.allowDuplicateEntries ?? false,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    compressedSize,
    maxCompressionRatio: options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
    isCompressed: format !== 'tar',
  };

  try {
    const result =
      format === 'zip'
        ? await processZipArchive(archivePath, opts)
        : await processTarArchive(
            archivePath,
            format,
            opts,
            options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          );

    const backupDir = `${safeDest}.prev-${process.pid}-${Date.now()}`;
    let movedPrev = false;
    try {
      if (fs.existsSync(safeDest)) {
        fs.renameSync(safeDest, backupDir);
        movedPrev = true;
      }
      fs.renameSync(stagingDir, safeDest);
      if (movedPrev) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (swapErr) {
      if (movedPrev && fs.existsSync(backupDir) && !fs.existsSync(safeDest)) {
        try {
          fs.renameSync(backupDir, safeDest);
        } catch {
          // Leave backup intact for manual recovery.
        }
      }
      throw swapErr;
    }

    return {
      format,
      filesExtracted: result.filesExtracted,
      dirsCreated: result.dirsCreated,
      symlinksCreated: result.symlinksCreated,
      totalBytesWritten: result.totalBytesWritten,
    };
  } finally {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}
