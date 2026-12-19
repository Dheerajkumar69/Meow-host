import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { FileKeyManager } from '@meowdeploy/security';
import {
  checkDatabaseIntegrity,
  createDatabaseContext,
  initialSchemaMigration,
  openDatabase,
  runMigrations,
} from '../index.js';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Migration 002_git_automation upgrade path', () => {
  it('upgrades a populated v1 database cleanly, backfills unique webhook tokens, allows preview ports, and preserves FK integrity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mig-v2-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'platform.db');
    const backupDir = path.join(dir, 'backups');
    const km = FileKeyManager.load({
      filePath: path.join(dir, 'keyring.json'),
      allowCreate: true,
    });

    // 1. Seed a v1 database with project, app, repo, and port allocation.
    const v1Db = openDatabase(dbPath);
    await runMigrations({ db: v1Db, migrations: [initialSchemaMigration] });
    const now = new Date().toISOString();
    v1Db
      .prepare("INSERT INTO projects (id, slug, name, created_at, updated_at) VALUES ('prj_1', 'demo', 'Demo', ?, ?)")
      .run(now, now);
    v1Db
      .prepare(
        `INSERT INTO applications (id, project_id, slug, name, health_check_json, created_at, updated_at)
         VALUES ('app_1', 'prj_1', 'web', 'Web', '{"type":"http"}', ?, ?)`,
      )
      .run(now, now);
    v1Db
      .prepare(
        `INSERT INTO repositories (id, application_id, provider, remote_url, owner, name, default_branch, created_at, updated_at)
         VALUES ('repo_1', 'app_1', 'github', 'https://github.com/octocat/web.git', 'octocat', 'web', 'main', ?, ?)`,
      )
      .run(now, now);
    v1Db
      .prepare(
        `INSERT INTO port_allocations (id, port, host, application_id, purpose, status, allocated_at)
         VALUES ('prt_1', 31001, '127.0.0.1', 'app_1', 'app', 'allocated', ?)`,
      )
      .run(now);
    v1Db.close();

    // 2. Re-open via createDatabaseContext (triggers backup-before-migrate + v2 migration).
    const ctx = await createDatabaseContext({
      dbPath,
      keyManager: km,
      backupDir,
      backupBaseDir: dir,
    });
    try {
      assert.ok(ctx.appliedVersions.includes(2));
      assert.ok(ctx.migrationBackupPath && fs.existsSync(ctx.migrationBackupPath));
      assert.equal(checkDatabaseIntegrity(ctx.db).ok, true);

      const repo = ctx.repos.repositories.findById('repo_1');
      assert.ok(repo);
      assert.ok(repo.webhookToken.length >= 24);
      assert.equal(ctx.repos.repositories.findByWebhookToken(repo.webhookToken)?.id, 'repo_1');

      // Existing port allocation preserved.
      assert.equal(ctx.repos.ports.findActiveByPort(31001)?.purpose, 'app');

      // New 'preview' port allocation works without colliding with 'app'.
      const previewPort = ctx.repos.ports.allocateSpecific({
        port: 31002,
        applicationId: 'app_1',
        purpose: 'preview',
      });
      assert.equal(previewPort.purpose, 'preview');
      assert.equal(ctx.repos.ports.findActiveByApplication('app_1', 'app')?.port, 31001);
      assert.equal(ctx.repos.ports.releasePreviewPorts('app_1'), 1);
      assert.equal(ctx.repos.ports.findActiveByPort(31001)?.status, 'allocated');

      // Preview deployments CRUD + protected release IDs.
      ctx.repos.previews.upsert({
        applicationId: 'app_1',
        prNumber: 12,
        branch: 'feat/test',
        releaseId: 'rel_pr12',
        status: 'running',
      });
      assert.deepEqual(ctx.repos.previews.listProtectedReleaseIds('app_1'), ['rel_pr12']);
    } finally {
      ctx.close();
    }
  });
});
