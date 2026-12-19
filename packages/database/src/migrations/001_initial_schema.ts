import type { Migration } from './types.js';

export const initialSchemaMigration: Migration = {
  version: 1,
  name: '001_initial_schema',
  upSql: `
    -- 1. users
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'developer', 'read_only')),
      totp_secret_enc TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1)),
      totp_last_step INTEGER,
      recovery_codes_json TEXT,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      disabled_at TEXT,
      last_login_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 2. sessions
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT,
      kind TEXT NOT NULL DEFAULT 'session' CHECK (kind IN ('session', 'api_token')),
      ip_address TEXT,
      user_agent TEXT,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);

    -- 3. projects
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      default_environment TEXT NOT NULL DEFAULT 'production'
        CHECK (default_environment IN ('production', 'preview', 'development')),
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 4. applications
    CREATE TABLE applications (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'server' CHECK (type IN ('static', 'server', 'worker')),
      security_mode TEXT NOT NULL DEFAULT 'trusted_single_user'
        CHECK (security_mode IN ('trusted_single_user', 'pre_provisioned_isolated_workers')),
      root_directory TEXT NOT NULL DEFAULT '.',
      install_command TEXT,
      build_command TEXT,
      start_command TEXT,
      output_directory TEXT,
      runtime_id TEXT,
      package_manager TEXT,
      health_check_json TEXT NOT NULL,
      restart_policy TEXT NOT NULL DEFAULT 'on_failure'
        CHECK (restart_policy IN ('always', 'on_failure', 'never')),
      max_restarts INTEGER NOT NULL DEFAULT 5,
      current_release_id TEXT,
      active_deployment_id TEXT,
      status TEXT NOT NULL DEFAULT 'idle'
        CHECK (status IN ('idle', 'deploying', 'running', 'stopped', 'degraded', 'failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, slug)
    );
    CREATE INDEX idx_applications_project_id ON applications(project_id);

    -- 5. git_credentials
    CREATE TABLE git_credentials (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'bitbucket', 'generic')),
      label TEXT NOT NULL,
      username TEXT,
      secret_enc TEXT NOT NULL,
      scopes_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 6. repositories
    CREATE TABLE repositories (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'bitbucket', 'generic')),
      remote_url TEXT NOT NULL,
      owner TEXT,
      name TEXT,
      default_branch TEXT NOT NULL DEFAULT 'main',
      webhook_secret_enc TEXT,
      credential_id TEXT REFERENCES git_credentials(id) ON DELETE SET NULL,
      auto_deploy INTEGER NOT NULL DEFAULT 0 CHECK (auto_deploy IN (0, 1)),
      preview_enabled INTEGER NOT NULL DEFAULT 0 CHECK (preview_enabled IN (0, 1)),
      last_synced_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 7. environments
    CREATE TABLE environments (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      name TEXT NOT NULL CHECK (name IN ('production', 'preview', 'development')),
      description TEXT,
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (application_id, name)
    );

    -- 8. environment_variables
    CREATE TABLE environment_variables (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      environment TEXT NOT NULL CHECK (environment IN ('production', 'preview', 'development')),
      scope TEXT NOT NULL DEFAULT 'runtime' CHECK (scope IN ('runtime', 'build')),
      key TEXT NOT NULL,
      value_enc TEXT NOT NULL,
      is_secret INTEGER NOT NULL DEFAULT 1 CHECK (is_secret IN (0, 1)),
      version INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (application_id, environment, scope, key)
    );
    CREATE INDEX idx_env_vars_app_env_scope
      ON environment_variables(application_id, environment, scope);

    -- 9. deployments
    CREATE TABLE deployments (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      release_id TEXT NOT NULL UNIQUE,
      environment TEXT NOT NULL DEFAULT 'production'
        CHECK (environment IN ('production', 'preview', 'development')),
      state TEXT NOT NULL CHECK (state IN (
        'REQUESTED',
        'QUEUED',
        'FETCHING_SOURCE',
        'PREPARING_ENVIRONMENT',
        'INSTALLING_DEPENDENCIES',
        'BUILDING',
        'PREPARING_RELEASE',
        'STARTING_CANDIDATE',
        'HEALTH_CHECK',
        'PROMOTING',
        'READY',
        'FAILED',
        'CANCELLED',
        'ROLLING_BACK',
        'ROLLED_BACK',
        'STOPPED',
        'RESTARTING'
      )),
      source_type TEXT NOT NULL CHECK (source_type IN ('git', 'archive', 'cli', 'rollback')),
      commit_sha TEXT,
      branch TEXT,
      commit_message TEXT,
      author_name TEXT,
      pr_number INTEGER,
      triggered_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      config_snapshot_json TEXT NOT NULL,
      internal_port INTEGER,
      health_check_result_json TEXT,
      error_message TEXT,
      exit_code INTEGER,
      rollback_from_deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_deployments_app_created ON deployments(application_id, created_at DESC);
    CREATE INDEX idx_deployments_state ON deployments(state);

    -- 10. deployment_events
    CREATE TABLE deployment_events (
      id TEXT PRIMARY KEY,
      deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      from_state TEXT,
      to_state TEXT NOT NULL,
      reason TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_deployment_events_dep ON deployment_events(deployment_id, created_at ASC);

    -- 11. build_logs
    CREATE TABLE build_logs (
      id TEXT PRIMARY KEY,
      deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      stream TEXT NOT NULL CHECK (stream IN ('stdout', 'stderr', 'system')),
      line TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (deployment_id, sequence)
    );
    CREATE INDEX idx_build_logs_dep_seq ON build_logs(deployment_id, sequence ASC);

    -- 12. runtime_processes
    CREATE TABLE runtime_processes (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
      pid INTEGER,
      process_start_time TEXT,
      command TEXT NOT NULL,
      internal_port INTEGER,
      status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'stopping', 'stopped', 'crashed')),
      restart_count INTEGER NOT NULL DEFAULT 0,
      last_health_status TEXT,
      last_health_at TEXT,
      started_at TEXT,
      stopped_at TEXT,
      exit_code INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_runtime_processes_app ON runtime_processes(application_id, status);

    -- 13. runtime_versions
    CREATE TABLE runtime_versions (
      id TEXT PRIMARY KEY,
      runtime_name TEXT NOT NULL,
      version TEXT NOT NULL,
      arch TEXT NOT NULL,
      glibc_min TEXT,
      install_path TEXT NOT NULL,
      sha256 TEXT,
      status TEXT NOT NULL CHECK (status IN ('installing', 'ready', 'broken', 'removing')),
      installed_at TEXT NOT NULL,
      UNIQUE (runtime_name, version, arch)
    );

    -- 14. port_allocations
    CREATE TABLE port_allocations (
      id TEXT PRIMARY KEY,
      port INTEGER NOT NULL CHECK (port >= 1024 AND port <= 65535),
      host TEXT NOT NULL DEFAULT '127.0.0.1',
      application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
      deployment_id TEXT REFERENCES deployments(id) ON DELETE SET NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('app', 'candidate', 'service', 'ingress')),
      status TEXT NOT NULL DEFAULT 'allocated' CHECK (status IN ('allocated', 'released')),
      allocated_at TEXT NOT NULL,
      released_at TEXT
    );
    CREATE UNIQUE INDEX idx_port_allocations_active_port
      ON port_allocations(port) WHERE status = 'allocated';
    CREATE INDEX idx_port_allocations_app ON port_allocations(application_id, status);

    -- 15. domains
    CREATE TABLE domains (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      hostname TEXT NOT NULL UNIQUE COLLATE NOCASE,
      environment TEXT NOT NULL DEFAULT 'production'
        CHECK (environment IN ('production', 'preview', 'development')),
      is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
      is_wildcard INTEGER NOT NULL DEFAULT 0 CHECK (is_wildcard IN (0, 1)),
      verification_token TEXT,
      dns_status TEXT NOT NULL DEFAULT 'pending' CHECK (dns_status IN ('pending', 'verified', 'failed')),
      routing_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (routing_status IN ('pending', 'active', 'inactive', 'error')),
      last_checked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_domains_app ON domains(application_id);

    -- 16. certificates
    CREATE TABLE certificates (
      id TEXT PRIMARY KEY,
      domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
      hostname TEXT NOT NULL COLLATE NOCASE,
      provider TEXT NOT NULL CHECK (provider IN ('upstream', 'acme_dns01', 'manual')),
      dns_credentials_enc TEXT,
      cert_path TEXT,
      key_path TEXT,
      issuer TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'active', 'expiring', 'expired', 'failed')),
      issued_at TEXT,
      expires_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_certificates_domain ON certificates(domain_id);
    CREATE INDEX idx_certificates_expires ON certificates(expires_at);

    -- 17. scheduled_jobs
    CREATE TABLE scheduled_jobs (
      id TEXT PRIMARY KEY,
      application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      cron_expression TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      command_json TEXT NOT NULL,
      timeout_ms INTEGER NOT NULL DEFAULT 300000,
      max_retries INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      overlap_policy TEXT NOT NULL DEFAULT 'skip' CHECK (overlap_policy IN ('skip', 'queue')),
      last_run_at TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_scheduled_jobs_next_run ON scheduled_jobs(enabled, next_run_at);

    -- 18. job_executions
    CREATE TABLE job_executions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'timed_out', 'skipped')),
      exit_code INTEGER,
      output_excerpt TEXT,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX idx_job_executions_job ON job_executions(job_id, started_at DESC);

    -- 19. persistent_volumes
    CREATE TABLE persistent_volumes (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      description TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      last_measured_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (application_id, name)
    );

    -- 20. backups
    CREATE TABLE backups (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('database', 'volume', 'full')),
      target_id TEXT,
      file_path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      status TEXT NOT NULL CHECK (status IN ('creating', 'verified', 'failed', 'restored')),
      notes TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      verified_at TEXT
    );
    CREATE INDEX idx_backups_created ON backups(created_at DESC);

    -- 21. audit_logs
    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY,
      actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_role TEXT,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      summary TEXT NOT NULL,
      metadata_json TEXT,
      ip_address TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_audit_logs_created ON audit_logs(created_at DESC);
    CREATE INDEX idx_audit_logs_actor ON audit_logs(actor_id, created_at DESC);
    CREATE INDEX idx_audit_logs_resource ON audit_logs(resource_type, resource_id);

    -- 22. platform_settings
    CREATE TABLE platform_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      is_encrypted INTEGER NOT NULL DEFAULT 0 CHECK (is_encrypted IN (0, 1)),
      updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    );

    -- 23. webhook_events
    CREATE TABLE webhook_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'bitbucket', 'generic')),
      delivery_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
      signature_valid INTEGER NOT NULL CHECK (signature_valid IN (0, 1)),
      status TEXT NOT NULL CHECK (status IN ('received', 'processed', 'ignored', 'rejected', 'failed')),
      payload_sha256 TEXT NOT NULL,
      error_message TEXT,
      received_at TEXT NOT NULL,
      processed_at TEXT,
      UNIQUE (provider, delivery_id)
    );
    CREATE INDEX idx_webhook_events_received ON webhook_events(received_at DESC);
  `,
  downSql: `
    DROP TABLE IF EXISTS webhook_events;
    DROP TABLE IF EXISTS platform_settings;
    DROP TABLE IF EXISTS audit_logs;
    DROP TABLE IF EXISTS backups;
    DROP TABLE IF EXISTS persistent_volumes;
    DROP TABLE IF EXISTS job_executions;
    DROP TABLE IF EXISTS scheduled_jobs;
    DROP TABLE IF EXISTS certificates;
    DROP TABLE IF EXISTS domains;
    DROP TABLE IF EXISTS port_allocations;
    DROP TABLE IF EXISTS runtime_versions;
    DROP TABLE IF EXISTS runtime_processes;
    DROP TABLE IF EXISTS build_logs;
    DROP TABLE IF EXISTS deployment_events;
    DROP TABLE IF EXISTS deployments;
    DROP TABLE IF EXISTS environment_variables;
    DROP TABLE IF EXISTS environments;
    DROP TABLE IF EXISTS repositories;
    DROP TABLE IF EXISTS git_credentials;
    DROP TABLE IF EXISTS applications;
    DROP TABLE IF EXISTS projects;
    DROP TABLE IF EXISTS sessions;
    DROP TABLE IF EXISTS users;
  `,
};

export const ALL_MIGRATIONS: readonly Migration[] = [initialSchemaMigration];
