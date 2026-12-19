import type { Migration } from './types.js';

export const runtimeInfrastructureMigration: Migration = {
  version: 3,
  name: '003_runtime_infrastructure',
  upSql: `
    -- 1. Extend scheduled_jobs for one-off runAt, description, backoff, and last status.
    ALTER TABLE scheduled_jobs ADD COLUMN description TEXT;
    ALTER TABLE scheduled_jobs ADD COLUMN run_at TEXT;
    ALTER TABLE scheduled_jobs ADD COLUMN retry_backoff_ms INTEGER NOT NULL DEFAULT 5000;
    ALTER TABLE scheduled_jobs ADD COLUMN last_status TEXT;
    ALTER TABLE scheduled_jobs ADD COLUMN last_error TEXT;

    -- 2. Extend job_executions for attempt count, trigger source, and duration.
    ALTER TABLE job_executions ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE job_executions ADD COLUMN trigger TEXT NOT NULL DEFAULT 'schedule';
    ALTER TABLE job_executions ADD COLUMN duration_ms INTEGER;

    -- 3. Notification providers (webhook / discord / telegram / email-config).
    CREATE TABLE notification_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('webhook', 'discord', 'telegram', 'email')),
      config_enc TEXT NOT NULL,
      events_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      cooldown_seconds INTEGER NOT NULL DEFAULT 300,
      last_sent_at TEXT,
      last_status TEXT,
      last_error TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 4. User-space and external managed services (SQLite, PostgreSQL, Redis/Valkey, External).
    CREATE TABLE managed_services (
      id TEXT PRIMARY KEY,
      application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
      name TEXT NOT NULL UNIQUE,
      engine TEXT NOT NULL CHECK (engine IN ('sqlite', 'postgres', 'redis', 'external')),
      mode TEXT NOT NULL CHECK (mode IN ('native_user_space', 'external', 'admin_provisioned')),
      status TEXT NOT NULL DEFAULT 'stopped'
        CHECK (status IN ('stopped', 'starting', 'running', 'failed', 'unsupported')),
      data_dir TEXT,
      internal_port INTEGER,
      connection_url_enc TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      version TEXT,
      last_health_status TEXT,
      last_health_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_managed_services_app ON managed_services(application_id);
  `,
  downSql: `
    DROP TABLE IF EXISTS managed_services;
    DROP TABLE IF EXISTS notification_providers;
  `,
};
