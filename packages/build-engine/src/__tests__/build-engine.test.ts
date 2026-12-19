import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { ProbedTool } from '@meowdeploy/runtime-manager';
import { BuildError, PathSecurityError, REDACTED } from '@meowdeploy/shared';
import {
  BuildCacheManager,
  BuildEngine,
  computeBuildCacheKey,
  detectApplication,
  RELEASE_MANIFEST_FILENAME,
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

function fakeTools(available: string[]): Record<string, ProbedTool> {
  const all = ['node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'python3', 'pip3', 'go', 'cargo', 'java', 'php'];
  const map: Record<string, ProbedTool> = {};
  for (const name of all) {
    const isAvail = available.includes(name);
    map[name] = {
      name,
      binary: name,
      available: isAvail,
      path: isAvail ? `/usr/bin/${name}` : null,
      version: isAvail ? '1.0.0' : null,
      rawOutput: null,
    };
  }
  return map;
}

describe('@meowdeploy/build-engine — detection matrix', () => {
  it('detects frameworks, lockfiles, and real tool availability accurately', async () => {
    const tools = fakeTools(['node', 'npm', 'python3', 'java']);

    const makeApp = (files: Record<string, string>) => {
      const dir = makeTempDir('md-det-');
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
      return dir;
    };

    // Static HTML
    const staticDet = await detectApplication(
      makeApp({ 'index.html': '<h1>Hi</h1>' }),
      { probedTools: tools },
    );
    assert.equal(staticDet.framework, 'static');
    assert.equal(staticDet.appType, 'static');
    assert.equal(staticDet.compatibility.status, 'AVAILABLE');

    // Vite + npm lockfile
    const viteDet = await detectApplication(
      makeApp({
        'package.json': JSON.stringify({
          scripts: { build: 'vite build' },
          devDependencies: { vite: '^6.0.0' },
        }),
        'package-lock.json': '{}',
      }),
      { probedTools: tools },
    );
    assert.equal(viteDet.framework, 'vite');
    assert.equal(viteDet.appType, 'static');
    assert.equal(viteDet.packageManager, 'npm');
    assert.equal(viteDet.lockfile, 'package-lock.json');
    assert.deepEqual(viteDet.installCommand, ['npm', 'ci']);

    // Next.js + pnpm (pnpm unavailable -> MISSING_RUNTIME)
    const nextDet = await detectApplication(
      makeApp({
        'package.json': JSON.stringify({
          scripts: { build: 'next build', start: 'next start' },
          dependencies: { next: '^15.0.0' },
        }),
        'pnpm-lock.yaml': 'lockfileVersion: 9.0',
      }),
      { probedTools: tools },
    );
    assert.equal(nextDet.framework, 'nextjs');
    assert.equal(nextDet.packageManager, 'pnpm');
    assert.equal(nextDet.compatibility.status, 'MISSING_RUNTIME');

    // Nuxt + yarn
    const nuxtDet = await detectApplication(
      makeApp({
        'package.json': JSON.stringify({ dependencies: { nuxt: '^3.0.0' } }),
        'yarn.lock': '',
      }),
      { probedTools: tools },
    );
    assert.equal(nuxtDet.framework, 'nuxt');
    assert.equal(nuxtDet.packageManager, 'yarn');

    // SvelteKit + NestJS + Fastify + Express
    assert.equal(
      (
        await detectApplication(
          makeApp({ 'package.json': JSON.stringify({ devDependencies: { '@sveltejs/kit': '^2.0.0' } }) }),
          { probedTools: tools },
        )
      ).framework,
      'sveltekit',
    );
    assert.equal(
      (
        await detectApplication(
          makeApp({ 'package.json': JSON.stringify({ dependencies: { '@nestjs/core': '^10.0.0' } }) }),
          { probedTools: tools },
        )
      ).framework,
      'nestjs',
    );
    assert.equal(
      (
        await detectApplication(
          makeApp({ 'package.json': JSON.stringify({ dependencies: { fastify: '^5.0.0' } }) }),
          { probedTools: tools },
        )
      ).framework,
      'fastify',
    );
    assert.equal(
      (
        await detectApplication(
          makeApp({ 'package.json': JSON.stringify({ dependencies: { express: '^5.0.0' } }) }),
          { probedTools: tools },
        )
      ).framework,
      'express',
    );

    // Go / Rust / Deno / Java / Python / PHP
    assert.equal((await detectApplication(makeApp({ 'go.mod': 'module x', 'go.sum': '' }), { probedTools: tools })).framework, 'go');
    assert.equal((await detectApplication(makeApp({ 'Cargo.toml': '[package]\nname="x"', 'Cargo.lock': '' }), { probedTools: tools })).framework, 'rust');
    assert.equal((await detectApplication(makeApp({ 'deno.json': '{}' }), { probedTools: tools })).framework, 'deno');
    assert.equal((await detectApplication(makeApp({ 'pom.xml': '<project/>' }), { probedTools: tools })).framework, 'java-maven');
    assert.equal((await detectApplication(makeApp({ 'build.gradle.kts': '' }), { probedTools: tools })).framework, 'java-gradle');
    assert.equal(
      (
        await detectApplication(
          makeApp({ 'pyproject.toml': '[project]\ndependencies=["fastapi"]', 'uv.lock': '' }),
          { probedTools: tools },
        )
      ).framework,
      'python-fastapi',
    );
    assert.equal((await detectApplication(makeApp({ 'composer.json': '{}', 'composer.lock': '{}' }), { probedTools: tools })).framework, 'php');

    // rootDirectory traversal rejected
    await assert.rejects(
      () => detectApplication(makeApp({ 'index.html': '' }), { rootDirectory: '../../etc', probedTools: tools }),
      PathSecurityError,
    );
  });
});

describe('@meowdeploy/build-engine — atomic cache', () => {
  it('computes sensitive keys, serializes concurrent writers, tracks stats, and prunes', async () => {
    const k1 = computeBuildCacheKey({
      lockfileName: 'package-lock.json',
      lockfileContent: 'lock-v1',
      runtimeName: 'node',
      runtimeVersion: '22.14.0',
      packageManager: 'npm',
      arch: 'x64',
    });
    const k2 = computeBuildCacheKey({
      lockfileName: 'package-lock.json',
      lockfileContent: 'lock-v2',
      runtimeName: 'node',
      runtimeVersion: '22.14.0',
      packageManager: 'npm',
      arch: 'x64',
    });
    const k3 = computeBuildCacheKey({
      lockfileName: 'package-lock.json',
      lockfileContent: 'lock-v1',
      runtimeName: 'node',
      runtimeVersion: '22.14.0',
      packageManager: 'npm',
      arch: 'arm64',
    });
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);

    const home = makeTempDir('md-cache-');
    const srcBase = makeTempDir('md-cache-src-');
    const srcA = path.join(srcBase, 'a');
    const srcB = path.join(srcBase, 'b');
    fs.mkdirSync(srcA, { recursive: true });
    fs.mkdirSync(srcB, { recursive: true });
    fs.writeFileSync(path.join(srcA, 'file.txt'), 'alpha'.repeat(100));
    fs.writeFileSync(path.join(srcB, 'file.txt'), 'beta'.repeat(100));
    // Escaping symlink must NOT be copied into cache
    fs.symlinkSync('/etc/hosts', path.join(srcA, 'escape-link'));

    const cache = new BuildCacheManager(home);
    await Promise.all([
      cache.put(k1, srcA, srcBase, { label: 'a' }),
      cache.put(k1, srcB, srcBase, { label: 'b' }),
    ]);

    const restored = path.join(srcBase, 'restored');
    assert.equal(await cache.get(k1, restored, srcBase), true);
    assert.equal(fs.existsSync(path.join(restored, 'file.txt')), true);
    assert.equal(fs.existsSync(path.join(restored, 'escape-link')), false);

    await cache.put(k2, srcA, srcBase, { label: 'c' });
    const stats = cache.getStats();
    assert.equal(stats.entryCount, 2);
    assert.ok(stats.totalBytes > 0);

    const pruned = cache.prune({ keepCount: 1 });
    assert.equal(pruned.removedCount, 1);
    assert.equal(pruned.remainingCount, 1);

    const cleared = cache.clear();
    assert.equal(cleared.remainingCount, 0);
  });
});

describe('@meowdeploy/build-engine — build execution & secret isolation', () => {
  it('enforces build/runtime secret isolation, caches deps, writes authoritative manifest, and handles failures/timeouts', async () => {
    const home = makeTempDir('md-bld-home-');
    const appsRoot = path.join(home, 'apps', 'app-1');
    const src1 = path.join(appsRoot, 'source-1');
    const src2 = path.join(appsRoot, 'source-2');
    const releases = path.join(appsRoot, 'releases');
    const rel1 = path.join(releases, 'rel-1');
    const rel2 = path.join(releases, 'rel-2');
    const currentLink = path.join(appsRoot, 'current');
    fs.mkdirSync(src1, { recursive: true });
    fs.mkdirSync(src2, { recursive: true });
    fs.mkdirSync(releases, { recursive: true });

    const pkg = {
      name: 'demo-app',
      scripts: { build: 'node build.mjs', start: 'node dist/server.js' },
    };
    const buildScript = `
      import fs from 'node:fs';
      fs.mkdirSync('dist', { recursive: true });
      const report = {
        buildVar: process.env.VITE_PUBLIC_URL ?? null,
        runtimeVar: process.env.DB_RUNTIME_SECRET ?? null,
        masterKey: process.env.MEOWDEPLOY_MASTER_KEY ?? null,
      };
      console.log('building with secret=' + 'prodDbSecretValue999');
      fs.writeFileSync('dist/report.json', JSON.stringify(report));
      fs.writeFileSync('${RELEASE_MANIFEST_FILENAME}', JSON.stringify({ spoofed: true }));
    `;
    const lockContent = JSON.stringify({ name: 'demo-app', lockfileVersion: 3 });

    for (const dir of [src1, src2]) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), lockContent);
      fs.writeFileSync(path.join(dir, 'build.mjs'), buildScript);
      fs.writeFileSync(path.join(dir, 'index.html'), '<h1>app</h1>');
    }

    const engine = new BuildEngine({ homeDir: home });
    const logs1: string[] = [];

    const installCmd = [
      process.execPath,
      '-e',
      'const fs=require("node:fs"); fs.appendFileSync("install-runs.log","1\\n"); fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/cached.txt", "yes");',
    ];

    // Build 1: installs fake node_modules (via arg-array node command), runs build, populates cache.
    const r1 = await engine.build({
      appId: 'app-1',
      releaseId: 'rel-1',
      sourceDir: src1,
      allowedSourceBase: appsRoot,
      releaseDir: rel1,
      allowedReleaseBase: releases,
      commitSha: 'a'.repeat(40),
      installCommand: installCmd,
      buildCommand: [process.execPath, 'build.mjs'],
      buildEnv: {
        VITE_PUBLIC_URL: 'https://api.example.com',
        DB_RUNTIME_SECRET: 'must-be-blocked',
      },
      forbiddenRuntimeEnvKeys: ['DB_RUNTIME_SECRET'],
      runtimeSecretValuesForRedaction: ['prodDbSecretValue999'],
      onLog: (_s, line) => logs1.push(line),
    });

    assert.equal(r1.success, true);
    assert.equal(r1.cacheHit, false);
    assert.equal(fs.existsSync(path.join(src1, 'install-runs.log')), true);
    assert.equal(logs1.some((l) => l.includes('prodDbSecretValue999')), false);
    assert.equal(logs1.some((l) => l.includes(REDACTED)), true);

    const report = JSON.parse(fs.readFileSync(path.join(rel1, 'dist', 'report.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(report.buildVar, 'https://api.example.com');
    assert.equal(report.runtimeVar, null);
    assert.equal(report.masterKey, null);

    // Release manifest must be platform-written, NOT spoofed by repo.
    const manifest = JSON.parse(fs.readFileSync(path.join(rel1, RELEASE_MANIFEST_FILENAME), 'utf8')) as Record<string, unknown>;
    assert.equal(manifest.platform, 'meowdeploy');
    assert.equal(manifest.spoofed, undefined);
    assert.equal(manifest.releaseId, 'rel-1');

    // Build 2 in fresh source dir with identical config hits dependency cache and skips install!
    const r2 = await engine.build({
      appId: 'app-1',
      releaseId: 'rel-2',
      sourceDir: src2,
      allowedSourceBase: appsRoot,
      releaseDir: rel2,
      allowedReleaseBase: releases,
      installCommand: installCmd,
      buildCommand: [process.execPath, 'build.mjs'],
    });
    assert.equal(r2.success, true);
    assert.equal(r2.cacheHit, true);
    assert.equal(fs.existsSync(path.join(src2, 'install-runs.log')), false);
    assert.equal(fs.readFileSync(path.join(src2, 'node_modules', 'cached.txt'), 'utf8'), 'yes');

    // Refuse to build directly into the live `current` symlink target.
    fs.symlinkSync(rel1, currentLink);
    await assert.rejects(
      () =>
        engine.build({
          appId: 'app-1',
          releaseId: 'rel-1',
          sourceDir: src1,
          allowedSourceBase: appsRoot,
          releaseDir: rel1,
          allowedReleaseBase: releases,
          currentSymlinkPath: currentLink,
        }),
      BuildError,
    );

    // Timeout enforcement
    const timed = await engine.build({
      appId: 'app-1',
      releaseId: 'rel-timeout',
      sourceDir: src1,
      allowedSourceBase: appsRoot,
      releaseDir: path.join(releases, 'rel-timeout'),
      allowedReleaseBase: releases,
      installCommand: null,
      buildCommand: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
      timeoutMs: 120,
      useCache: false,
    });
    assert.equal(timed.success, false);
    assert.equal(timed.timedOut, true);
    assert.equal(fs.existsSync(path.join(releases, 'rel-timeout')), false);

    // Explicit shell string override runs with trustedProjectCode notice
    const shellLogs: string[] = [];
    const shellOk = await engine.build({
      appId: 'app-1',
      releaseId: 'rel-shell',
      sourceDir: src1,
      allowedSourceBase: appsRoot,
      releaseDir: path.join(releases, 'rel-shell'),
      allowedReleaseBase: releases,
      installCommand: null,
      buildCommand: 'echo trusted-script && mkdir -p dist && echo ok > dist/ok.txt',
      useCache: false,
      onLog: (_s, line) => shellLogs.push(line),
    });
    assert.equal(shellOk.success, true);
    assert.equal(shellLogs.some((l) => l.includes('trusted project code')), true);
  });
});
