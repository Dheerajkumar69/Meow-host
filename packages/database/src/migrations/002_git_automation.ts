import crypto from 'node:crypto';
import type { Migration } from './types.js';

export const gitAutomationMigration: Migration = {
  version: 2,
  name: '002_git_automation',
  foreignKeys: false,
  upSql: `
    -- 1. Extend repositories with opaque webhook lookup token and automation settings.
    ALTER TABLE repositories ADD COLUMN webhook_token TEXT;
    ALTER TABLE repositories ADD COLUMN preview_base_domain TEXT;
    ALTER TABLE repositories ADD COLUMN max_active_previews INTEGER NOT NULL DEFAULT 5;
    ALTER TABLE repositories ADD COLUMN report_commit_status INTEGER NOT NULL DEFAULT 0
      CHECK (report_commit_status IN (0, 1));
    ALTER TABLE repositories ADD COLUMN api_base_url TEXT;

    -- 2. Rebuild port_allocations to allow dedicated 'preview' ports without colliding with 'app'/'candidate'/'service'.
    CREATE TABLE port_allocations_new (
      id TEXT PRIMARY KEY,
      port INTEGER NOT NULL CHECK (port >= 1024 AND port <= 65535),
      host TEXT NOT NULL DEFAULT '127.0.0.1',
      application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
      deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('app', 'candidate', 'preview', 'service', 'ingress')),
      status TEXT NOT NULL DEFAULT 'allocated' CHECK (status IN ('allocated', 'released')),
      allocated_at TEXT NOT NULL,
      released_at TEXT
    );

    INSERT INTO port_allocations_new (
      id, port, host, application_id, deployment_id, purpose, status, allocated_at, released_at
    )
    SELECT id, port, host, application_id, deployment_id, purpose, status, allocated_at, released_at
    FROM port_allocations;

    DROP TABLE port_allocations;
    ALTER TABLE port_allocations_new RENAME TO port_allocations;

    CREATE UNIQUE INDEX idx_port_allocations_active_port
      ON port_allocations(port) WHERE status = 'allocated';
    CREATE INDEX idx_port_allocations_app ON port_allocations(application_id, status);

    -- 3. Pull request / merge request preview deployments tracking.
    CREATE TABLE preview_deployments (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      pr_number INTEGER NOT NULL CHECK (pr_number >= 1),
      branch TEXT NOT NULL,
      commit_sha TEXT,
      title TEXT,
      author_name TEXT,
      html_url TEXT,
      deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
      release_id TEXT,
      domain_id TEXT REFERENCES domains(id) ON DELETE SET NULL,
      hostname TEXT,
      internal_port INTEGER,
      process_key TEXT,
      status TEXT NOT NULL CHECK (status IN ('building', 'running', 'failed', 'stopped', 'cleaning_up', 'closed')),
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      UNIQUE (application_id, pr_number)
    );
    CREATE INDEX idx_preview_deployments_app_status ON preview_deployments(application_id, status);
    CREATE INDEX idx_preview_deployments_status_updated ON preview_deployments(status, updated_at);
  `,
  up(db) {
    // Backfill unique opaque webhook tokens for any existing repository rows.
    const rows = db
      .prepare('SELECT id FROM repositories WHERE webhook_token IS NULL')
      .all() as Array<{ id: string }>;
    const updateStmt = db.prepare('UPDATE repositories SET webhook_token = ? WHERE id = ?');
    for (const row of rows) {
      updateStmt.run(crypto.randomBytes(24).toString('base64url'), row.id);
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_repositories_webhook_token
        ON repositories(webhook_token);
    `);
  },
  downSql: `
    DROP TABLE IF EXISTS preview_deployments;
    DROP INDEX IF EXISTS idx_repositories_webhook_token;
  `,
};
