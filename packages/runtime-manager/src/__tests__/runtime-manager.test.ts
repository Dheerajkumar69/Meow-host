import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { createDatabaseContext } from '@meowdeploy/database';
import { StaticKeyManager } from '@meowdeploy/security';
import { ConflictError, RuntimeError } from '@meowdeploy/shared';
import {
  assertValidRuntimeVersion,
  compareVersions,
  detectHostPlatform,
  getRuntimeAdapter,
  isGlibcCompatible,
  parseGlibcVersionFromLddOutput,
  parseSha256SumsFile,
  probeInstalledRuntimes,
  RuntimeManager,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildTarGz(
  entries: Array<{ name: string; content?: string; mode?: number; typeFlag?: string; linkName?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const hdr = Buffer.alloc(512, 0);
    const data = entry.content !== undefined ? Buffer.from(entry.content, 'utf8') : Buffer.alloc(0);
    const typeFlag = entry.typeFlag ?? '0';
    const mode = entry.mode ?? (typeFlag === '5' ? 0o755 : 0o644);
    hdr.write(entry.name.slice(0, 100), 0, 'utf8');
    hdr.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(`${data.byteLength.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr.write('00000000000\0', 136, 'ascii');
    hdr.write('        ', 148, 'ascii');
    hdr.write(typeFlag, 156, 'ascii');
    if (entry.linkName) hdr.write(entry.linkName.slice(0, 100), 157, 'utf8');
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i]!;
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(hdr);
    if (data.byteLength > 0) {
      blocks.push(data);
      const pad = (512 - (data.byteLength % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('@meowdeploy/runtime-manager — system info & adapters', () => {
  it('parses glibc/musl outputs and checks compatibility accurately', async () => {
    assert.deepEqual(parseGlibcVersionFromLddOutput('ldd (GNU libc) 2.39'), {
      libc: 'glibc',
      glibcVersion: '2.39',
    });
    assert.deepEqual(parseGlibcVersionFromLddOutput('ldd (Ubuntu GLIBC 2.35-0ubuntu3) 2.35'), {
      libc: 'glibc',
      glibcVersion: '2.35',
    });
    assert.deepEqual(parseGlibcVersionFromLddOutput('musl libc (x86_64)\nVersion 1.2.4'), {
      libc: 'musl',
      glibcVersion: null,
    });

    assert.equal(compareVersions('2.28', '2.35'), -1);
    assert.equal(compareVersions('2.35.0', '2.35'), 0);
    assert.equal(compareVersions('2.44', '2.28'), 1);

    assert.equal(isGlibcCompatible({ libc: 'glibc', glibcVersion: '2.35' }, '2.28').compatible, true);
    assert.equal(isGlibcCompatible({ libc: 'glibc', glibcVersion: '2.17' }, '2.28').compatible, false);
    assert.equal(isGlibcCompatible({ libc: 'musl', glibcVersion: null }, '2.28').compatible, false);

    const host = await detectHostPlatform();
    assert.equal(host.os, 'linux');
    assert.ok(host.libc === 'glibc' || host.libc === 'musl' || host.libc === 'unknown');

    const probed = await probeInstalledRuntimes();
    assert.equal(probed.node?.available, true);
    assert.ok(probed.node?.version);
    assert.equal(probed.npm?.available, true);
  });

  it('validates pinned versions and SHASUMS256 parsing strictly', () => {
    assert.equal(assertValidRuntimeVersion('v22.14.0'), '22.14.0');
    assert.throws(() => assertValidRuntimeVersion('latest'), RuntimeError);
    assert.throws(() => assertValidRuntimeVersion('../22.14.0'), RuntimeError);
    assert.throws(() => assertValidRuntimeVersion('22'), RuntimeError);

    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    const sums = `${h1}  node-v22.14.0-linux-x64.tar.xz\n${h2} *other.tar.gz\n`;
    assert.equal(parseSha256SumsFile(sums, 'node-v22.14.0-linux-x64.tar.xz'), h1);
    assert.equal(parseSha256SumsFile(sums, 'other.tar.gz'), h2);
    assert.throws(() => parseSha256SumsFile(sums, 'missing.tar.xz'), RuntimeError);
    assert.throws(
      () => parseSha256SumsFile(`${h1}  a.tgz\n${h2}  a.tgz\n`, 'a.tgz'),
      RuntimeError,
    );

    const nodePlan = getRuntimeAdapter('node').planDownload('22.14.0', 'linux', 'x64');
    assert.equal(nodePlan.archiveUrl, 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz');
    assert.equal(nodePlan.glibcMin, '2.28');
    assert.throws(() => getRuntimeAdapter('python').planDownload('3.12.0', 'linux', 'x64'), RuntimeError);
  });
});

describe('@meowdeploy/runtime-manager — install lifecycle & safety', () => {
  it('installs verified runtime, enforces checksum/glibc/smoke checks, serializes installs, and blocks removal when referenced', async () => {
    const home = makeTempDir('md-rt-home-');
    const km = new StaticKeyManager(crypto.randomBytes(32), 'k1');
    const dbCtx = await createDatabaseContext({
      dbPath: path.join(home, 'data', 'platform.db'),
      keyManager: km,
      backupDir: path.join(home, 'data', 'backups'),
      backupBaseDir: home,
    });

    try {
      const manager = new RuntimeManager({
        homeDir: home,
        runtimesRepo: dbCtx.repos.runtimes,
      });

      const goodTar = buildTarGz([
        { name: 'node-v22.99.0-linux-x64/', typeFlag: '5' },
        { name: 'node-v22.99.0-linux-x64/bin/', typeFlag: '5' },
        {
          name: 'node-v22.99.0-linux-x64/bin/node',
          content: '#!/bin/sh\necho v22.99.0\n',
          mode: 0o755,
        },
        {
          name: 'node-v22.99.0-linux-x64/bin/node-alias',
          typeFlag: '2',
          linkName: 'node',
        },
      ]);
      const goodArchivePath = path.join(home, 'good-node.tar.gz');
      fs.writeFileSync(goodArchivePath, goodTar);
      const goodSha = sha256Hex(goodTar);

      // 1. Checksum mismatch rejected BEFORE extraction.
      await assert.rejects(
        () =>
          manager.installRuntime({
            runtimeName: 'node',
            version: '22.99.1',
            customSource: {
              archivePath: goodArchivePath,
              archiveFormat: 'tar.gz',
              expectedSha256: '0'.repeat(64),
              stripComponents: 1,
              binaryRelPath: 'bin/node',
            },
          }),
        RuntimeError,
      );
      const badRec = dbCtx.repos.runtimes.findBySpec('node', '22.99.1', process.arch);
      assert.equal(badRec?.status, 'broken');
      assert.equal(fs.existsSync(badRec!.installPath), false);

      // 2. Incompatible glibcMin rejected BEFORE install.
      await assert.rejects(
        () =>
          manager.installRuntime({
            runtimeName: 'node',
            version: '22.99.2',
            customSource: {
              archivePath: goodArchivePath,
              archiveFormat: 'tar.gz',
              expectedSha256: goodSha,
              stripComponents: 1,
              binaryRelPath: 'bin/node',
              glibcMin: '99.0',
            },
          }),
        RuntimeError,
      );
      assert.equal(dbCtx.repos.runtimes.findBySpec('node', '22.99.2', process.arch), null);

      // 3. Failing smoke test marks broken and cleans up.
      const failingTar = buildTarGz([
        { name: 'pkg/bin/', typeFlag: '5' },
        {
          name: 'pkg/bin/node',
          content: '#!/bin/sh\necho "GLIBC_2.99 not found" >&2\nexit 1\n',
          mode: 0o755,
        },
      ]);
      const failingPath = path.join(home, 'fail-node.tar.gz');
      fs.writeFileSync(failingPath, failingTar);
      await assert.rejects(
        () =>
          manager.installRuntime({
            runtimeName: 'node',
            version: '22.99.3',
            customSource: {
              archivePath: failingPath,
              archiveFormat: 'tar.gz',
              expectedSha256: sha256Hex(failingTar),
              stripComponents: 1,
              binaryRelPath: 'bin/node',
            },
          }),
        /incompatible/i,
      );
      assert.equal(dbCtx.repos.runtimes.findBySpec('node', '22.99.3', process.arch)?.status, 'broken');

      // 4. Concurrent valid install succeeds once and serializes safely.
      const [r1, r2] = await Promise.all([
        manager.installRuntime({
          runtimeName: 'node',
          version: '22.99.0',
          customSource: {
            archivePath: goodArchivePath,
            archiveFormat: 'tar.gz',
            expectedSha256: goodSha,
            stripComponents: 1,
            binaryRelPath: 'bin/node',
          },
        }),
        manager.installRuntime({
          runtimeName: 'node',
          version: '22.99.0',
          customSource: {
            archivePath: goodArchivePath,
            archiveFormat: 'tar.gz',
            expectedSha256: goodSha,
            stripComponents: 1,
            binaryRelPath: 'bin/node',
          },
        }),
      ]);
      assert.equal(r1.id, r2.id);
      assert.equal(r1.status, 'ready');
      assert.equal(r1.sha256, goodSha);

      const resolved = manager.resolveRuntimeEnv(r1.id);
      assert.ok(resolved.envPatch.PATH.startsWith(`${resolved.binDir}${path.delimiter}`));
      assert.equal(manager.verifyRuntimeIntegrity(r1.id).ok, true);

      // 5. Referencing application blocks removal with ConflictError.
      const proj = dbCtx.repos.projects.create({ slug: 'proj-rt', name: 'RT Proj' });
      const app = dbCtx.repos.applications.create({
        projectId: proj.id,
        slug: 'app-rt',
        name: 'RT App',
        runtimeId: r1.id,
      });
      assert.throws(() => manager.removeRuntime(r1.id), ConflictError);
      assert.equal(manager.listInstalled().find((item) => item.id === r1.id)?.referencingApps, 1);

      // Unpin and remove cleanly.
      dbCtx.repos.applications.update(app.id, { runtimeId: null });
      manager.removeRuntime(r1.id);
      assert.equal(fs.existsSync(r1.installPath), false);
      assert.equal(dbCtx.repos.runtimes.findById(r1.id), null);
    } finally {
      dbCtx.close();
    }
  });
});
