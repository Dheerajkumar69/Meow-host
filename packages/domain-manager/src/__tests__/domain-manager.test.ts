import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { StaticKeyManager } from '@meowdeploy/security';
import {
  ensureAppDirectories,
  ensurePlatformDirectories,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import {
  buildPreviewHostname,
  DomainManager,
  getVerificationRecordName,
  validateAndNormalizeHostname,
  verifyDomainDns,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'md-domain-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@meowdeploy/domain-manager', () => {
  it('validates bare hostnames, wildcards, and preview hostnames strictly', () => {
    assert.deepEqual(validateAndNormalizeHostname('App.Example.COM.'), {
      hostname: 'app.example.com',
      baseDomain: 'app.example.com',
      isWildcard: false,
    });
    assert.deepEqual(validateAndNormalizeHostname('*.example.com'), {
      hostname: '*.example.com',
      baseDomain: 'example.com',
      isWildcard: true,
    });
    assert.equal(getVerificationRecordName('*.example.com'), '_meowdeploy.example.com');
    assert.equal(buildPreviewHostname('my-web_app', 42, 'preview.example.com'), 'pr-42-my-web-app.preview.example.com');

    assert.throws(() => validateAndNormalizeHostname('https://app.example.com'));
    assert.throws(() => validateAndNormalizeHostname('app.example.com:8080'));
    assert.throws(() => validateAndNormalizeHostname('foo.*.example.com'));
    assert.throws(() => validateAndNormalizeHostname('127.0.0.1'));
    assert.throws(() => validateAndNormalizeHostname('localhost'));
    assert.throws(() => validateAndNormalizeHostname('bad\nhost.example.com'));
  });

  it('verifies DNS TXT ownership (multi-chunk) and reports honest routing guidance', async () => {
    const res = await verifyDomainDns({
      hostname: '*.example.com',
      verificationToken: 'md-verify-abc123',
      expectedServerIps: ['203.0.113.10'],
      ingressPort: 8080,
      resolver: {
        async resolveTxt(name) {
          assert.equal(name, '_meowdeploy.example.com');
          return [['md-verify-', 'abc123']];
        },
        async resolve4(name) {
          assert.ok(name.startsWith('md-probe-'));
          return ['203.0.113.10'];
        },
        async resolve6() {
          return [];
        },
        async resolveCname() {
          return [];
        },
      },
    });
    assert.equal(res.ownershipVerified, true);
    assert.equal(res.dnsStatus, 'verified');
    assert.equal(res.matchesExpectedIp, true);
    assert.ok(res.routingNote.includes('8080'));

    const failed = await verifyDomainDns({
      hostname: 'app.example.com',
      verificationToken: 'md-verify-expected',
      resolver: {
        async resolveTxt() {
          return [['wrong-token']];
        },
        async resolve4() {
          throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        },
        async resolve6() {
          throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        },
        async resolveCname() {
          throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        },
      },
    });
    assert.equal(failed.ownershipVerified, false);
    assert.equal(failed.dnsStatus, 'failed');
    assert.equal(failed.resolvesToHost, false);
  });

  it('builds authoritative ingress routes and reconciles routing statuses honestly', async () => {
    const homeDir = makeTempDir();
    const paths = ensurePlatformDirectories(homeDir);
    const keyManager = new StaticKeyManager(Buffer.from('a'.repeat(64), 'hex'));
    const dbContext = await createDatabaseContext({
      dbPath: paths.databaseFile,
      keyManager,
      backupDir: paths.databaseBackups,
      backupBaseDir: paths.root,
    });
    const eventBus = new TypedEventBus<PlatformEventMap>();
    const events: string[] = [];
    eventBus.on('domain.status_changed', (e) => {
      events.push(`${e.hostname}:${e.routingStatus}`);
    });

    try {
      const project = dbContext.repos.projects.create({ slug: 'proj1', name: 'Project 1' });
      const serverApp = dbContext.repos.applications.create({
        projectId: project.id,
        slug: 'api',
        name: 'API',
        type: 'server',
      });
      const staticApp = dbContext.repos.applications.create({
        projectId: project.id,
        slug: 'web',
        name: 'Web',
        type: 'static',
      });
      const workerApp = dbContext.repos.applications.create({
        projectId: project.id,
        slug: 'worker',
        name: 'Worker',
        type: 'worker',
      });

      // Server app has an active allocated port; static app has a live current symlink.
      dbContext.repos.ports.allocateSpecific({
        port: 31001,
        host: '127.0.0.1',
        applicationId: serverApp.id,
        purpose: 'app',
      });
      dbContext.repos.applications.update(serverApp.id, { status: 'running' });

      const staticPaths = ensureAppDirectories(homeDir, staticApp.id);
      const relDir = path.join(staticPaths.releases, 'rel-1');
      fs.mkdirSync(relDir, { recursive: true });
      fs.writeFileSync(path.join(relDir, 'index.html'), '<h1>Hi</h1>');
      fs.symlinkSync('releases/rel-1', staticPaths.current);
      dbContext.repos.applications.update(staticApp.id, {
        currentReleaseId: 'rel-1',
        status: 'running',
      });

      let reloadedCount = 0;
      const manager = new DomainManager({
        homeDir,
        dbContext,
        eventBus,
        onRoutesChanged(routes) {
          reloadedCount = routes.length;
        },
      });

      const dApi = manager.addDomain({
        applicationId: serverApp.id,
        hostname: 'api.example.com',
        isPrimary: true,
      });
      const dWeb = manager.addDomain({
        applicationId: staticApp.id,
        hostname: 'web.example.com',
      });
      const dWorker = manager.addDomain({
        applicationId: workerApp.id,
        hostname: 'worker.example.com',
      });

      // Preview domain creation & isolated preview release routing.
      const prevRelDir = path.join(staticPaths.releases, 'rel-pr-7');
      fs.mkdirSync(prevRelDir, { recursive: true });
      fs.writeFileSync(path.join(prevRelDir, 'index.html'), '<h1>PR 7</h1>');

      const prev = manager.createPreviewDomain({
        applicationId: webAppId(staticApp.id),
        prNumber: 7,
        baseDomain: 'preview.example.com',
      });
      assert.equal(prev.environment, 'preview');
      assert.equal(prev.hostname, 'pr-7-web.preview.example.com');

      // Without an active preview_deployments record, preview domain must NOT route to production.
      const syncWithoutPreview = await manager.syncRoutes(true);
      assert.equal(syncWithoutPreview.routeCount, 2);
      assert.equal(dbContext.repos.domains.findById(prev.id)?.routingStatus, 'inactive');

      // Once the isolated preview deployment is running, it routes to its own release dir.
      dbContext.repos.previews.upsert({
        applicationId: staticApp.id,
        prNumber: 7,
        branch: 'feat/pr-7',
        releaseId: 'rel-pr-7',
        domainId: prev.id,
        hostname: prev.hostname,
        status: 'running',
      });

      const syncOn = await manager.syncRoutes(true);
      assert.equal(syncOn.routeCount, 3);
      assert.equal(syncOn.proxyRouteCount, 1);
      assert.equal(syncOn.staticRouteCount, 2);
      assert.equal(reloadedCount, 3);
      assert.equal(dbContext.repos.domains.findById(prev.id)?.routingStatus, 'active');

      assert.equal(dbContext.repos.domains.findById(dApi.id)?.routingStatus, 'active');
      assert.equal(dbContext.repos.domains.findById(dWeb.id)?.routingStatus, 'active');
      assert.equal(dbContext.repos.domains.findById(dWorker.id)?.routingStatus, 'inactive');

      // When ingress is NOT bound, domains must NOT be reported active.
      await manager.syncRoutes(false);
      assert.equal(dbContext.repos.domains.findById(dApi.id)?.routingStatus, 'inactive');

      const removed = manager.cleanupPreviewDomains(staticApp.id, 7);
      assert.deepEqual(removed, ['pr-7-web.preview.example.com']);
      assert.ok(events.length > 0);
    } finally {
      dbContext.close();
    }
  });
});

function webAppId(id: string): string {
  return id;
}
