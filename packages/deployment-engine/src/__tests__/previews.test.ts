import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDatabaseContext } from '@meowdeploy/database';
import { DomainManager } from '@meowdeploy/domain-manager';
import { BoundedLogBuffer, createLogger } from '@meowdeploy/logging';
import { StaticKeyManager } from '@meowdeploy/security';
import { getAppPaths, TypedEventBus, type PlatformEventMap } from '@meowdeploy/shared';
import { DeploymentEngine } from '../deployment-engine.js';
import { readCurrentReleaseId } from '../symlink.js';

function writeStaticSite(dir: string, label: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><title>${label}</title><h1>${label}</h1>`);
}

describe('Isolated PR Preview Deployments & Routing', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('deploys a static PR preview without touching production current symlink and routes domains independently', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-prev-home-'));
    const prodSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'md-prev-prod-'));
    const prSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'md-prev-pr-'));
    dirs.push(homeDir, prodSrc, prSrc);

    writeStaticSite(prodSrc, 'PROD');
    writeStaticSite(prSrc, 'PR-42');

    const keyManager = new StaticKeyManager(Buffer.alloc(32, 7));
    const dbContext = await createDatabaseContext({ dbPath: ':memory:', keyManager });
    try {
      const logger = createLogger({ level: 'error', component: 'test', buffer: new BoundedLogBuffer(100) });
      const eventBus = new TypedEventBus<PlatformEventMap>();
      const domainManager = new DomainManager({
        homeDir,
        dbContext,
        eventBus,
        ingressPort: 8080,
      });

      const engine = new DeploymentEngine({
        homeDir,
        dbContext,
        eventBus,
        logger,
        maxConcurrency: 2,
      });

      const proj = dbContext.repos.projects.create({ slug: 'demo', name: 'Demo' });
      const app = dbContext.repos.applications.create({
        projectId: proj.id,
        slug: 'site',
        name: 'Site',
        type: 'static',
      });

      // Deploy production
      const prodDep = await engine.triggerDeployment({
        applicationId: app.id,
        environment: 'production',
        localSourceDir: prodSrc,
      });
      await engine.waitForIdle(prodDep.deploymentId);

      const appPaths = getAppPaths(homeDir, app.id);
      assert.equal(readCurrentReleaseId(appPaths), prodDep.releaseId);

      const prodDomain = domainManager.addDomain({
        applicationId: app.id,
        hostname: 'site.example.com',
        environment: 'production',
        isPrimary: true,
      });

      // Deploy PR #42 preview
      const prDep = await engine.triggerDeployment({
        applicationId: app.id,
        environment: 'preview',
        branch: 'feat/pr-42',
        prNumber: 42,
        previewTitle: 'Add banner',
        localSourceDir: prSrc,
      });
      await engine.waitForIdle(prDep.deploymentId);

      // Production current symlink & DB record MUST be unchanged
      assert.equal(readCurrentReleaseId(appPaths), prodDep.releaseId);
      assert.equal(dbContext.repos.applications.findById(app.id)!.currentReleaseId, prodDep.releaseId);

      const preview = dbContext.repos.previews.findByAppAndPr(app.id, 42);
      assert.ok(preview);
      assert.equal(preview.status, 'running');
      assert.equal(preview.releaseId, prDep.releaseId);

      const prDomain = domainManager.createPreviewDomain({
        applicationId: app.id,
        prNumber: 42,
        baseDomain: 'preview.example.com',
      });
      dbContext.repos.previews.markStatus(preview.id, 'running', {
        domainId: prDomain.id,
        hostname: prDomain.hostname,
      });

      // Ingress routes point production -> current symlink, preview -> exact preview release dir
      const built = domainManager.buildIngressRoutes();
      const prodRoute = built.routes.find((r) => r.domainId === prodDomain.id);
      const prRoute = built.routes.find((r) => r.domainId === prDomain.id);
      assert.ok(prodRoute && prodRoute.kind === 'static');
      assert.ok(prRoute && prRoute.kind === 'static');
      assert.equal(prodRoute.staticConfig?.rootDir, appPaths.current);
      assert.equal(prRoute.staticConfig?.rootDir, path.join(appPaths.releases, prDep.releaseId));

      // Cleanup removes PR preview release & domain without harming production
      const cleanup = await engine.cleanupPreview(app.id, 42);
      assert.equal(cleanup.cleaned, true);
      assert.equal(cleanup.releaseRemoved, true);
      domainManager.cleanupPreviewDomains(app.id, 42);

      assert.equal(readCurrentReleaseId(appPaths), prodDep.releaseId);
      assert.equal(fs.existsSync(path.join(appPaths.releases, prodDep.releaseId)), true);
      assert.equal(fs.existsSync(path.join(appPaths.releases, prDep.releaseId)), false);
      assert.equal(dbContext.repos.previews.findByAppAndPr(app.id, 42)!.status, 'closed');
    } finally {
      dbContext.close();
    }
  });
});
