import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import {
  assertSafeIdentifier,
  ConflictError,
  HealthCheckConfigSchema,
  NotFoundError,
  type HealthCheckConfig,
  type RestartPolicy,
  type SecurityMode,
} from '@meowdeploy/shared';
import { withTransaction } from '../connection.js';

export type ApplicationType = 'static' | 'server' | 'worker';
export type ApplicationStatus = 'idle' | 'deploying' | 'running' | 'stopped' | 'degraded' | 'failed';

export interface ApplicationRecord {
  id: string;
  projectId: string;
  slug: string;
  name: string;
  type: ApplicationType;
  securityMode: SecurityMode;
  rootDirectory: string;
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  outputDirectory: string | null;
  runtimeId: string | null;
  packageManager: string | null;
  healthCheck: HealthCheckConfig;
  restartPolicy: RestartPolicy;
  maxRestarts: number;
  currentReleaseId: string | null;
  activeDeploymentId: string | null;
  status: ApplicationStatus;
  createdAt: string;
  updatedAt: string;
}

interface RawApplicationRow {
  id: string;
  project_id: string;
  slug: string;
  name: string;
  type: ApplicationType;
  security_mode: SecurityMode;
  root_directory: string;
  install_command: string | null;
  build_command: string | null;
  start_command: string | null;
  output_directory: string | null;
  runtime_id: string | null;
  package_manager: string | null;
  health_check_json: string;
  restart_policy: RestartPolicy;
  max_restarts: number;
  current_release_id: string | null;
  active_deployment_id: string | null;
  status: ApplicationStatus;
  created_at: string;
  updated_at: string;
}

function toApplication(row: RawApplicationRow): ApplicationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    slug: row.slug,
    name: row.name,
    type: row.type,
    securityMode: row.security_mode,
    rootDirectory: row.root_directory,
    installCommand: row.install_command,
    buildCommand: row.build_command,
    startCommand: row.start_command,
    outputDirectory: row.output_directory,
    runtimeId: row.runtime_id,
    packageManager: row.package_manager,
    healthCheck: HealthCheckConfigSchema.parse(JSON.parse(row.health_check_json)),
    restartPolicy: row.restart_policy,
    maxRestarts: Number(row.max_restarts),
    currentReleaseId: row.current_release_id,
    activeDeploymentId: row.active_deployment_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ApplicationsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    id?: string;
    projectId: string;
    slug: string;
    name: string;
    type?: ApplicationType;
    securityMode?: SecurityMode;
    rootDirectory?: string;
    installCommand?: string | null;
    buildCommand?: string | null;
    startCommand?: string | null;
    outputDirectory?: string | null;
    runtimeId?: string | null;
    packageManager?: string | null;
    healthCheck?: Partial<HealthCheckConfig>;
    restartPolicy?: RestartPolicy;
    maxRestarts?: number;
  }): ApplicationRecord {
    const id = input.id ?? generateId('app');
    const slug = assertSafeIdentifier(input.slug.trim(), 'application slug');
    const now = new Date().toISOString();
    const healthCheck = HealthCheckConfigSchema.parse(input.healthCheck ?? {});

    return withTransaction(this.db, () => {
      try {
        this.db
          .prepare(
            `INSERT INTO applications (
               id, project_id, slug, name, type, security_mode, root_directory,
               install_command, build_command, start_command, output_directory,
               runtime_id, package_manager, health_check_json, restart_policy,
               max_restarts, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.projectId,
            slug,
            input.name.trim(),
            input.type ?? 'server',
            input.securityMode ?? 'trusted_single_user',
            input.rootDirectory ?? '.',
            input.installCommand ?? null,
            input.buildCommand ?? null,
            input.startCommand ?? null,
            input.outputDirectory ?? null,
            input.runtimeId ?? null,
            input.packageManager ?? null,
            JSON.stringify(healthCheck),
            input.restartPolicy ?? 'on_failure',
            input.maxRestarts ?? 5,
            now,
            now,
          );
      } catch (err) {
        if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
          throw new ConflictError(`An application with slug '${slug}' already exists in this project.`);
        }
        throw err;
      }

      // Automatically provision the three standard environments.
      const insertEnv = this.db.prepare(
        `INSERT INTO environments (id, application_id, name, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const envName of ['production', 'preview', 'development'] as const) {
        insertEnv.run(generateId('env'), id, envName, envName === 'production' ? 1 : 0, now, now);
      }

      return this.findById(id)!;
    });
  }

  public findById(id: string): ApplicationRecord | null {
    const row = this.db.prepare('SELECT * FROM applications WHERE id = ?').get(id) as
      | RawApplicationRow
      | undefined;
    return row ? toApplication(row) : null;
  }

  public findByProjectAndSlug(projectId: string, slug: string): ApplicationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM applications WHERE project_id = ? AND slug = ?')
      .get(projectId, slug) as RawApplicationRow | undefined;
    return row ? toApplication(row) : null;
  }

  public list(options: { projectId?: string; page?: number; limit?: number } = {}): {
    items: ApplicationRecord[];
    total: number;
  } {
    const page = options.page ?? 1;
    const limit = options.limit ?? 25;
    const offset = (page - 1) * limit;

    if (options.projectId) {
      const totalRow = this.db
        .prepare('SELECT COUNT(*) AS count FROM applications WHERE project_id = ?')
        .get(options.projectId) as { count: number };
      const rows = this.db
        .prepare(
          'SELECT * FROM applications WHERE project_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
        )
        .all(options.projectId, limit, offset) as unknown as RawApplicationRow[];
      return { items: rows.map(toApplication), total: Number(totalRow.count) };
    }

    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM applications').get() as {
      count: number;
    };
    const rows = this.db
      .prepare('SELECT * FROM applications ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as unknown as RawApplicationRow[];
    return { items: rows.map(toApplication), total: Number(totalRow.count) };
  }

  public update(
    id: string,
    patch: Partial<{
      name: string;
      rootDirectory: string;
      installCommand: string | null;
      buildCommand: string | null;
      startCommand: string | null;
      outputDirectory: string | null;
      runtimeId: string | null;
      packageManager: string | null;
      healthCheck: Partial<HealthCheckConfig>;
      restartPolicy: RestartPolicy;
      maxRestarts: number;
      currentReleaseId: string | null;
      activeDeploymentId: string | null;
      status: ApplicationStatus;
    }>,
  ): ApplicationRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Application', id);
    const now = new Date().toISOString();
    const healthCheck = patch.healthCheck
      ? HealthCheckConfigSchema.parse({ ...existing.healthCheck, ...patch.healthCheck })
      : existing.healthCheck;

    this.db
      .prepare(
        `UPDATE applications
         SET name = ?, root_directory = ?, install_command = ?, build_command = ?,
             start_command = ?, output_directory = ?, runtime_id = ?, package_manager = ?,
             health_check_json = ?, restart_policy = ?, max_restarts = ?,
             current_release_id = ?, active_deployment_id = ?, status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.rootDirectory ?? existing.rootDirectory,
        patch.installCommand !== undefined ? patch.installCommand : existing.installCommand,
        patch.buildCommand !== undefined ? patch.buildCommand : existing.buildCommand,
        patch.startCommand !== undefined ? patch.startCommand : existing.startCommand,
        patch.outputDirectory !== undefined ? patch.outputDirectory : existing.outputDirectory,
        patch.runtimeId !== undefined ? patch.runtimeId : existing.runtimeId,
        patch.packageManager !== undefined ? patch.packageManager : existing.packageManager,
        JSON.stringify(healthCheck),
        patch.restartPolicy ?? existing.restartPolicy,
        patch.maxRestarts ?? existing.maxRestarts,
        patch.currentReleaseId !== undefined ? patch.currentReleaseId : existing.currentReleaseId,
        patch.activeDeploymentId !== undefined
          ? patch.activeDeploymentId
          : existing.activeDeploymentId,
        patch.status ?? existing.status,
        now,
        id,
      );

    return this.findById(id)!;
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM applications WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Application', id);
  }
}
