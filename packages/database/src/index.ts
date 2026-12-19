import type { DatabaseSync } from 'node:sqlite';
import type { KeyManager } from '@meowdeploy/security';
import { checkDatabaseIntegrity, openDatabase, type OpenDatabaseOptions } from './connection.js';
import { initialSchemaMigration } from './migrations/001_initial_schema.js';
import { gitAutomationMigration } from './migrations/002_git_automation.js';
import { runtimeInfrastructureMigration } from './migrations/003_runtime_infrastructure.js';
import { runMigrations } from './migrations/runner.js';
import type { Migration } from './migrations/types.js';
import { ApplicationsRepository } from './repositories/applications.js';
import { AuditLogsRepository } from './repositories/audit.js';
import { BackupsRepository } from './repositories/backups.js';
import { DeploymentsRepository } from './repositories/deployments.js';
import { DomainsRepository } from './repositories/domains.js';
import { EnvironmentsRepository } from './repositories/environments.js';
import { GitCredentialsRepository } from './repositories/git-credentials.js';
import { JobsRepository } from './repositories/jobs.js';
import { BuildLogsRepository } from './repositories/logs.js';
import { NotificationsRepository } from './repositories/notifications.js';
import { PortsRepository } from './repositories/ports.js';
import { PreviewDeploymentsRepository } from './repositories/previews.js';
import { ProcessesRepository } from './repositories/processes.js';
import { ProjectsRepository } from './repositories/projects.js';
import { RepositoriesRepository } from './repositories/repositories.js';
import { RuntimesRepository } from './repositories/runtimes.js';
import { ServicesRepository } from './repositories/services.js';
import { SessionsRepository } from './repositories/sessions.js';
import { SettingsRepository } from './repositories/settings.js';
import { UsersRepository } from './repositories/users.js';
import { VolumesRepository } from './repositories/volumes.js';
import { WebhooksRepository } from './repositories/webhooks.js';

export * from './connection.js';
export * from './backup.js';
export * from './migrations/types.js';
export * from './migrations/runner.js';
export * from './migrations/001_initial_schema.js';
export * from './migrations/002_git_automation.js';
export * from './migrations/003_runtime_infrastructure.js';
export * from './repositories/users.js';
export * from './repositories/sessions.js';
export * from './repositories/projects.js';
export * from './repositories/applications.js';
export * from './repositories/backups.js';
export * from './repositories/environments.js';
export * from './repositories/git-credentials.js';
export * from './repositories/jobs.js';
export * from './repositories/deployments.js';
export * from './repositories/logs.js';
export * from './repositories/notifications.js';
export * from './repositories/ports.js';
export * from './repositories/previews.js';
export * from './repositories/processes.js';
export * from './repositories/repositories.js';
export * from './repositories/runtimes.js';
export * from './repositories/services.js';
export * from './repositories/domains.js';
export * from './repositories/audit.js';
export * from './repositories/settings.js';
export * from './repositories/volumes.js';
export * from './repositories/webhooks.js';

export interface DatabaseContext {
  db: DatabaseSync;
  appliedVersions: number[];
  migrationBackupPath: string | null;
  repos: {
    users: UsersRepository;
    sessions: SessionsRepository;
    projects: ProjectsRepository;
    applications: ApplicationsRepository;
    backups: BackupsRepository;
    environments: EnvironmentsRepository;
    gitCredentials: GitCredentialsRepository;
    repositories: RepositoriesRepository;
    runtimes: RuntimesRepository;
    jobs: JobsRepository;
    deployments: DeploymentsRepository;
    buildLogs: BuildLogsRepository;
    notifications: NotificationsRepository;
    ports: PortsRepository;
    previews: PreviewDeploymentsRepository;
    processes: ProcessesRepository;
    services: ServicesRepository;
    domains: DomainsRepository;
    auditLogs: AuditLogsRepository;
    settings: SettingsRepository;
    volumes: VolumesRepository;
    webhooks: WebhooksRepository;
  };
  close(): void;
}

export async function createDatabaseContext(options: {
  dbPath: string;
  keyManager: KeyManager;
  backupDir?: string;
  backupBaseDir?: string;
  migrations?: readonly Migration[];
  dbOptions?: OpenDatabaseOptions;
}): Promise<DatabaseContext> {
  const db = openDatabase(options.dbPath, options.dbOptions);
  const migrations = options.migrations ?? [
    initialSchemaMigration,
    gitAutomationMigration,
    runtimeInfrastructureMigration,
  ];

  const migrationResult = await runMigrations({
    db,
    migrations,
    dbPath: options.dbPath,
    ...(options.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
    ...(options.backupBaseDir !== undefined ? { backupBaseDir: options.backupBaseDir } : {}),
  });

  const integrity = checkDatabaseIntegrity(db);
  if (!integrity.ok) {
    db.close();
    throw new Error(
      `Database failed startup integrity check: ${integrity.integrityErrors.join('; ')} (fk violations: ${integrity.foreignKeyViolations.length})`,
    );
  }

  return {
    db,
    appliedVersions: migrationResult.appliedVersions,
    migrationBackupPath: migrationResult.backupPath,
    repos: {
      users: new UsersRepository(db),
      sessions: new SessionsRepository(db),
      projects: new ProjectsRepository(db),
      applications: new ApplicationsRepository(db),
      backups: new BackupsRepository(db),
      environments: new EnvironmentsRepository(db, options.keyManager),
      gitCredentials: new GitCredentialsRepository(db, options.keyManager),
      repositories: new RepositoriesRepository(db, options.keyManager),
      runtimes: new RuntimesRepository(db),
      jobs: new JobsRepository(db),
      deployments: new DeploymentsRepository(db),
      buildLogs: new BuildLogsRepository(db),
      notifications: new NotificationsRepository(db, options.keyManager),
      ports: new PortsRepository(db),
      previews: new PreviewDeploymentsRepository(db),
      processes: new ProcessesRepository(db),
      services: new ServicesRepository(db, options.keyManager),
      domains: new DomainsRepository(db),
      auditLogs: new AuditLogsRepository(db),
      settings: new SettingsRepository(db, options.keyManager),
      volumes: new VolumesRepository(db),
      webhooks: new WebhooksRepository(db),
    },
    close(): void {
      db.close();
    },
  };
}
