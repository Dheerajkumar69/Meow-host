import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { ArchiveSecurityError, GitError, SsrfBlockedError } from '@meowdeploy/shared';
import {
  checkGitAvailability,
  createGitProviderAdapter,
  extractArchiveSafely,
  fetchRepositorySource,
  inspectArchive,
  parseProviderFromUrl,
  validateCommitSha,
  validateGitRef,
  validateGitRemoteUrl,
  verifyRemoteAccess,
  withTempAskpass,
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

// Pure helper to build a USTAR tar buffer with valid checksums for exact security tests.
function buildTarBuffer(
  entries: Array<{
    name: string;
    content?: Buffer | string;
    typeFlag?: string;
    linkName?: string;
    mode?: number;
  }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const hdr = Buffer.alloc(512, 0);
    const data =
      entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, 'utf8');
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
    if (entry.linkName) {
      hdr.write(entry.linkName.slice(0, 100), 157, 'utf8');
    }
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
  return Buffer.concat(blocks);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(
  entries: Array<{
    name: string;
    content?: Buffer | string;
    mode?: number;
    method?: 0 | 8;
    corruptCrc?: boolean;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw =
      entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const sum = entry.corruptCrc ? (crc32(raw) ^ 0xff) >>> 0 : crc32(raw);
    const unixMode = entry.mode ?? (entry.name.endsWith('/') ? 0o040755 : 0o100644);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(compressed.byteLength, 18);
    lfh.writeUInt32LE(raw.byteLength, 22);
    lfh.writeUInt16LE(nameBuf.byteLength, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix made-by
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(compressed.byteLength, 20);
    cdh.writeUInt32LE(raw.byteLength, 24);
    cdh.writeUInt16LE(nameBuf.byteLength, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.byteLength + nameBuf.byteLength + compressed.byteLength;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function pktLine(payload: string | Buffer): Buffer {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = (data.byteLength + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), data]);
}

async function startSmartGitHttpServer(bareRepoDir: string, expectedToken: string): Promise<{
  url: string;
  receivedAuthHeaders: string[];
  close: () => Promise<void>;
}> {
  const receivedAuthHeaders: string[] = [];

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth) receivedAuthHeaders.push(auth);
    const expected = `Basic ${Buffer.from(`x-access-token:${expectedToken}`).toString('base64')}`;
    if (auth !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      res.end('Unauthorized');
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (
      req.method === 'GET' &&
      parsedUrl.pathname.endsWith('/info/refs') &&
      parsedUrl.searchParams.get('service') === 'git-upload-pack'
    ) {
      res.writeHead(200, {
        'Content-Type': 'application/x-git-upload-pack-advertisement',
        'Cache-Control': 'no-cache',
      });
      res.write(pktLine('# service=git-upload-pack\n'));
      res.write('0000');
      const child = spawn('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', bareRepoDir]);
      child.stdout.pipe(res);
      child.on('error', () => res.end());
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname.endsWith('/git-upload-pack')) {
      res.writeHead(200, {
        'Content-Type': 'application/x-git-upload-pack-result',
        'Cache-Control': 'no-cache',
      });
      const child = spawn('git', ['upload-pack', '--stateless-rpc', bareRepoDir]);
      req.pipe(child.stdin);
      child.stdout.pipe(res);
      child.on('error', () => res.end());
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}/acme/demo.git`,
    receivedAuthHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('@meowdeploy/git-provider — URL validation & askpass', () => {
  it('validates remote URLs, blocks unsafe protocols/creds/SSRF, and parses providers', async () => {
    const publicDns = async () => [{ address: '140.82.114.4', family: 4 }];
    const ok = await validateGitRemoteUrl('https://github.com/acme/web-app.git', {
      dnsResolver: publicDns,
    });
    assert.equal(ok.provider, 'github');
    assert.equal(ok.owner, 'acme');
    assert.equal(ok.name, 'web-app');

    assert.equal(parseProviderFromUrl('https://gitlab.com/group/sub/svc.git').provider, 'gitlab');
    assert.equal(parseProviderFromUrl('https://bitbucket.org/team/repo.git').provider, 'bitbucket');
    assert.equal(parseProviderFromUrl('https://git.example.com/org/app.git').provider, 'generic');

    await assert.rejects(() => validateGitRemoteUrl('file:///etc/passwd'), GitError);
    await assert.rejects(() => validateGitRemoteUrl('ext::sh -c id'), GitError);
    await assert.rejects(() => validateGitRemoteUrl('http://github.com/a/b.git'), GitError);
    await assert.rejects(() => validateGitRemoteUrl('https://user:token@github.com/a/b.git'), GitError);
    await assert.rejects(() => validateGitRemoteUrl('-u/evil'), GitError);
    await assert.rejects(
      () =>
        validateGitRemoteUrl('https://internal.example/a/b.git', {
          dnsResolver: async () => [{ address: '127.0.0.1', family: 4 }],
        }),
      SsrfBlockedError,
    );

    assert.equal(validateGitRef('main'), 'main');
    assert.equal(validateGitRef('release/v1.2'), 'release/v1.2');
    assert.throws(() => validateGitRef('--upload-pack=evil'), GitError);
    assert.throws(() => validateGitRef('refs/../heads/main'), GitError);
    assert.throws(() => validateGitRef('main.lock'), GitError);
    assert.equal(validateCommitSha('ABCDEF1234'), 'abcdef1234');
    assert.throws(() => validateCommitSha('not-a-sha'), GitError);
  });

  it('creates 0700 askpass dir without embedding secret and always cleans up', async () => {
    const tmpBase = makeTempDir('md-ap-');
    let capturedDir = '';
    const secret = 'ghp_askpassSecretToken987654';

    await assert.rejects(
      () =>
        withTempAskpass(
          { username: 'bot', token: secret },
          async (ctx) => {
            capturedDir = ctx.helperDir;
            assert.equal(fs.statSync(ctx.helperDir).mode & 0o777, 0o700);
            const scriptContent = fs.readFileSync(ctx.env.GIT_ASKPASS!, 'utf8');
            assert.equal(scriptContent.includes(secret), false);
            assert.equal(ctx.env.MEOWDEPLOY_GIT_TOKEN, secret);
            throw new Error('simulated failure');
          },
          tmpBase,
        ),
      /simulated failure/,
    );

    assert.ok(capturedDir.length > 0);
    assert.equal(fs.existsSync(capturedDir), false);
  });
});

describe('@meowdeploy/git-provider — real Git fetch over authenticated HTTP', () => {
  it('verifies access and fetches exact commit via temp askpass without leaking tokens', async () => {
    const availability = await checkGitAvailability();
    assert.equal(availability.available, true);

    const root = makeTempDir('md-git-');
    const bareRepo = path.join(root, 'remote.git');
    const workRepo = path.join(root, 'work');
    const baseDir = path.join(root, 'apps');
    const targetDir = path.join(baseDir, 'app-1', 'source');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(workRepo, { recursive: true });

    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo]);
    execFileSync('git', ['init', '-b', 'main', workRepo]);
    execFileSync('git', ['-C', workRepo, 'config', 'user.email', 'ci@example.com']);
    execFileSync('git', ['-C', workRepo, 'config', 'user.name', 'CI Bot']);

    fs.writeFileSync(path.join(workRepo, 'index.js'), 'console.log("v1");\n');
    execFileSync('git', ['-C', workRepo, 'add', '.']);
    execFileSync('git', ['-C', workRepo, 'commit', '-m', 'initial commit']);
    const sha1 = execFileSync('git', ['-C', workRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    fs.writeFileSync(path.join(workRepo, 'index.js'), 'console.log("v2");\n');
    execFileSync('git', ['-C', workRepo, 'add', '.']);
    execFileSync('git', ['-C', workRepo, 'commit', '-m', 'second commit']);
    execFileSync('git', ['-C', workRepo, 'remote', 'add', 'origin', bareRepo]);
    execFileSync('git', ['-C', workRepo, 'push', 'origin', 'main']);

    const secretToken = 'ghp_liveHttpTestSecretToken123456';
    const srv = await startSmartGitHttpServer(bareRepo, secretToken);
    const logs: string[] = [];
    const tmpBase = makeTempDir('md-git-ap-');

    try {
      const adapter = createGitProviderAdapter('generic');
      const verify = await verifyRemoteAccess({
        remoteUrl: srv.url,
        credential: { username: 'x-access-token', token: secretToken },
        allowInsecureHttp: true,
        allowPrivateHosts: true,
        tempBaseDir: tmpBase,
      });
      assert.equal(verify.accessible, true);
      assert.deepEqual(verify.branches, ['main']);
      assert.ok(srv.receivedAuthHeaders.length >= 1);

      const meta = await adapter.fetchSource({
        remoteUrl: srv.url,
        targetDir,
        allowedBaseDir: baseDir,
        branch: 'main',
        commitSha: sha1,
        credential: { username: 'x-access-token', token: secretToken },
        allowInsecureHttp: true,
        allowPrivateHosts: true,
        tempBaseDir: tmpBase,
        onLog: (_stream, line) => logs.push(line),
      });

      assert.equal(meta.commitSha, sha1);
      assert.equal(meta.commitMessage, 'initial commit');
      assert.equal(meta.authorName, 'CI Bot');
      assert.equal(fs.readFileSync(path.join(targetDir, 'index.js'), 'utf8'), 'console.log("v1");\n');

      // Token must NEVER appear in .git/config or logs.
      const gitConfig = fs.readFileSync(path.join(targetDir, '.git', 'config'), 'utf8');
      assert.equal(gitConfig.includes(secretToken), false);
      assert.equal(logs.some((l) => l.includes(secretToken)), false);
      assert.equal(fs.readdirSync(tmpBase).length, 0);

      // Wrong credential must fail cleanly without replacing existing targetDir.
      await assert.rejects(
        () =>
          fetchRepositorySource({
            remoteUrl: srv.url,
            targetDir,
            allowedBaseDir: baseDir,
            branch: 'main',
            credential: { username: 'x-access-token', token: 'wrong-token-value' },
            allowInsecureHttp: true,
            allowPrivateHosts: true,
            tempBaseDir: tmpBase,
          }),
        GitError,
      );
      assert.equal(fs.readFileSync(path.join(targetDir, 'index.js'), 'utf8'), 'console.log("v1");\n');
    } finally {
      await srv.close();
    }
  });
});

describe('@meowdeploy/git-provider — safe archive extraction', () => {
  it('extracts valid tar, tar.gz, tar.xz, and zip with stripComponents & contained symlinks', async () => {
    const root = makeTempDir('md-arc-');
    const base = path.join(root, 'out');
    fs.mkdirSync(base);

    const tarBuf = buildTarBuffer([
      { name: 'pkg-1.0/', typeFlag: '5', mode: 0o755 },
      { name: 'pkg-1.0/bin/', typeFlag: '5', mode: 0o755 },
      { name: 'pkg-1.0/bin/app.sh', content: '#!/bin/sh\necho ok\n', mode: 0o4755 }, // setuid must be stripped
      { name: 'pkg-1.0/bin/alias', typeFlag: '2', linkName: 'app.sh' },
      { name: 'pkg-1.0/README.md', content: 'hello\n', mode: 0o666 }, // world-write must be stripped
    ]);

    const tarPath = path.join(root, 'a.tar');
    fs.writeFileSync(tarPath, tarBuf);
    const tgzPath = path.join(root, 'a.tar.gz');
    fs.writeFileSync(tgzPath, zlib.gzipSync(tarBuf));
    const txzPath = path.join(root, 'a.tar.xz');
    execFileSync('xz', ['-c', tarPath], { stdio: ['ignore', fs.openSync(txzPath, 'w'), 'ignore'] });

    for (const [label, archivePath] of [
      ['tar', tarPath],
      ['tgz', tgzPath],
      ['txz', txzPath],
    ] as const) {
      const dest = path.join(base, label);
      const res = await extractArchiveSafely(archivePath, dest, base, {
        stripComponents: 1,
        symlinkPolicy: 'contained_only',
      });
      assert.equal(res.filesExtracted, 2);
      assert.equal(res.symlinksCreated, 1);
      const appMode = fs.statSync(path.join(dest, 'bin/app.sh')).mode & 0o7777;
      assert.equal(appMode & 0o4000, 0); // setuid stripped
      assert.equal(appMode & 0o0002, 0); // world-write stripped
      const readmeMode = fs.statSync(path.join(dest, 'README.md')).mode & 0o7777;
      assert.equal(readmeMode & 0o0002, 0);
      assert.equal(fs.readlinkSync(path.join(dest, 'bin/alias')), 'app.sh');
    }

    // ZIP roundtrip
    const zipPath = path.join(root, 'a.zip');
    fs.writeFileSync(
      zipPath,
      buildZipBuffer([
        { name: 'root/hello.txt', content: 'zip-content' },
        { name: 'root/sub/nested.txt', content: 'nested', method: 0 },
      ]),
    );
    const zipDest = path.join(base, 'zip');
    const zipRes = await extractArchiveSafely(zipPath, zipDest, base, { stripComponents: 1 });
    assert.equal(zipRes.filesExtracted, 2);
    assert.equal(fs.readFileSync(path.join(zipDest, 'hello.txt'), 'utf8'), 'zip-content');
    assert.equal(fs.readFileSync(path.join(zipDest, 'sub/nested.txt'), 'utf8'), 'nested');
  });

  it('rejects traversal, absolute paths, symlink escapes, hardlinks, FIFOs, duplicates, and bombs', async () => {
    const root = makeTempDir('md-arc-sec-');
    const base = path.join(root, 'out');
    fs.mkdirSync(base);

    const badCases: Array<{ name: string; buf: Buffer; policy?: 'reject' | 'contained_only' }> = [
      { name: 'dotdot', buf: buildTarBuffer([{ name: '../evil.txt', content: 'x' }]) },
      { name: 'abs', buf: buildTarBuffer([{ name: '/etc/evil', content: 'x' }]) },
      { name: 'backslash', buf: buildTarBuffer([{ name: 'a\\..\\evil', content: 'x' }]) },
      { name: 'hardlink', buf: buildTarBuffer([{ name: 'hl', typeFlag: '1', linkName: '/etc/passwd' }]) },
      { name: 'fifo', buf: buildTarBuffer([{ name: 'pipe', typeFlag: '6' }]) },
      { name: 'symlink-rejected', buf: buildTarBuffer([{ name: 'lnk', typeFlag: '2', linkName: 'a' }]), policy: 'reject' },
      {
        name: 'symlink-escape',
        buf: buildTarBuffer([{ name: 'lnk', typeFlag: '2', linkName: '../../etc/passwd' }]),
        policy: 'contained_only',
      },
      {
        name: 'symlink-abs',
        buf: buildTarBuffer([{ name: 'lnk', typeFlag: '2', linkName: '/etc/passwd' }]),
        policy: 'contained_only',
      },
      {
        name: 'symlink-parent-write',
        buf: buildTarBuffer([
          { name: 'sub/', typeFlag: '5' },
          { name: 'sub/dirlink', typeFlag: '2', linkName: '..' },
          { name: 'sub/dirlink/pwned', content: 'x' },
        ]),
        policy: 'contained_only',
      },
      {
        name: 'duplicate',
        buf: buildTarBuffer([
          { name: 'dup.txt', content: '1' },
          { name: 'dup.txt', content: '2' },
        ]),
      },
    ];

    for (const tc of badCases) {
      const p = path.join(root, `${tc.name}.tar`);
      fs.writeFileSync(p, tc.buf);
      const dest = path.join(base, tc.name);
      await assert.rejects(
        () =>
          extractArchiveSafely(p, dest, base, {
            symlinkPolicy: tc.policy ?? 'reject',
          }),
        ArchiveSecurityError,
        `Expected ArchiveSecurityError for case '${tc.name}'`,
      );
      assert.equal(fs.existsSync(dest), false, `Destination must not exist after failed '${tc.name}'`);
    }

    // ZIP CRC corruption
    const corruptZip = path.join(root, 'corrupt.zip');
    fs.writeFileSync(corruptZip, buildZipBuffer([{ name: 'a.txt', content: 'data', corruptCrc: true }]));
    await assert.rejects(
      () => extractArchiveSafely(corruptZip, path.join(base, 'corrupt'), base),
      ArchiveSecurityError,
    );

    // Compression ratio bomb (2 MB of zeroes gzips to ~2 KB -> ~1000x)
    const bombTar = buildTarBuffer([{ name: 'zeros.bin', content: Buffer.alloc(2 * 1024 * 1024, 0) }]);
    const bombTgz = path.join(root, 'bomb.tar.gz');
    fs.writeFileSync(bombTgz, zlib.gzipSync(bombTar));
    await assert.rejects(
      () => extractArchiveSafely(bombTgz, path.join(base, 'bomb'), base, { maxCompressionRatio: 50 }),
      ArchiveSecurityError,
    );

    // Inspect dry-run + maxEntries
    const manyTar = path.join(root, 'many.tar');
    fs.writeFileSync(
      manyTar,
      buildTarBuffer([
        { name: 'a', content: '1' },
        { name: 'b', content: '2' },
        { name: 'c', content: '3' },
      ]),
    );
    const inspected = await inspectArchive(manyTar);
    assert.equal(inspected.entries.length, 3);
    await assert.rejects(
      () => extractArchiveSafely(manyTar, path.join(base, 'many'), base, { maxEntries: 2 }),
      ArchiveSecurityError,
    );
  });
});
