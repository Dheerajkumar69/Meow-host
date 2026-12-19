import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { NotFoundError } from '@meowdeploy/shared';

export type PreviewDeploymentStatus =
  | 'building'
  | 'running'
  | 'failed'
  | 'stopped'
  | 'cleaning_up'
  | 'closed';

export interface PreviewDeploymentRecord {
  id: string;
  applicationId: string;
  prNumber: number;
  branch: string;
  commitSha: string | null;
  title: string | null;
  authorName: string | null;
  htmlUrl: string | null;
  deploymentId: string | null;
  releaseId: string | null;
  domainId: string | null;
  hostname: string | null;
  internalPort: number | null;
  processKey: string | null;
  status: PreviewDeploymentStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

interface RawPreviewRow {
  id: string;
  application_id: string;
  pr_number: number;
  branch: string;
  commit_sha: string | null;
  title: string | null;
  author_name: string | null;
  html_url: string | null;
  deployment_id: string | null;
  release_id: string | null;
  domain_id: string | null;
  hostname: string | null;
  internal_port: number | null;
  process_key: string | null;
  status: PreviewDeploymentStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

function toPreview(row: RawPreviewRow): PreviewDeploymentRecord {
  return {
    id: row.id,
    applicationId: row.application_id,
    prNumber: Number(row.pr_number),
    branch: row.branch,
    commitSha: row.commit_sha,
    title: row.title,
    authorName: row.author_name,
    htmlUrl: row.html_url,
    deploymentId: row.deployment_id,
    releaseId: row.release_id,
    domainId: row.domain_id,
    hostname: row.hostname,
    internalPort: row.internal_port !== null ? Number(row.internal_port) : null,
    processKey: row.process_key,
    status: row.status,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

export class PreviewDeploymentsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsert(input: {
    applicationId: string;
    prNumber: number;
    branch: string;
    commitSha?: string | null;
    title?: string | null;
    authorName?: string | null;
    htmlUrl?: string | null;
    deploymentId?: string | null;
    releaseId?: string | null;
    domainId?: string | null;
    hostname?: string | null;
    internalPort?: number | null;
    processKey?: string | null;
    status: PreviewDeploymentStatus;
    lastError?: string | null;
  }): PreviewDeploymentRecord {
    const existing = this.findByAppAndPr(input.applicationId, input.prNumber);
    const now = new Date().toISOString();
    const closedAt = input.status === 'closed' ? now : null;

    if (existing) {
      this.db
        .prepare(
          `UPDATE preview_deployments
           SET branch = ?, commit_sha = ?, title = ?, author_name = ?, html_url = ?,
               deployment_id = ?, release_id = ?, domain_id = ?, hostname = ?,
               internal_port = ?, process_key = ?, status = ?, last_error = ?,
               updated_at = ?, closed_at = ?
           WHERE id = ?`,
        )
        .run(
          input.branch,
          input.commitSha !== undefined ? input.commitSha : existing.commitSha,
          input.title !== undefined ? input.title : existing.title,
          input.authorName !== undefined ? input.authorName : existing.authorName,
          input.htmlUrl !== undefined ? input.htmlUrl : existing.htmlUrl,
          input.deploymentId !== undefined ? input.deploymentId : existing.deploymentId,
          input.releaseId !== undefined ? input.releaseId : existing.releaseId,
          input.domainId !== undefined ? input.domainId : existing.domainId,
          input.hostname !== undefined ? input.hostname : existing.hostname,
          input.internalPort !== undefined ? input.internalPort : existing.internalPort,
          input.processKey !== undefined ? input.processKey : existing.processKey,
          input.status,
          input.lastError !== undefined ? input.lastError : existing.lastError,
          now,
          closedAt,
          existing.id,
        );
      return this.findById(existing.id)!;
    }

    const id = generateId('prv');
    this.db
      .prepare(
        `INSERT INTO preview_deployments (
           id, application_id, pr_number, branch, commit_sha, title, author_name, html_url,
           deployment_id, release_id, domain_id, hostname, internal_port, process_key,
           status, last_error, created_at, updated_at, closed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.applicationId,
        input.prNumber,
        input.branch,
        input.commitSha ?? null,
        input.title ?? null,
        input.authorName ?? null,
        input.htmlUrl ?? null,
        input.deploymentId ?? null,
        input.releaseId ?? null,
        input.domainId ?? null,
        input.hostname ?? null,
        input.internalPort ?? null,
        input.processKey ?? null,
        input.status,
        input.lastError ?? null,
        now,
        now,
        closedAt,
      );

    return this.findById(id)!;
  }

  public findById(id: string): PreviewDeploymentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM preview_deployments WHERE id = ?')
      .get(id) as RawPreviewRow | undefined;
    return row ? toPreview(row) : null;
  }

  public findByAppAndPr(applicationId: string, prNumber: number): PreviewDeploymentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM preview_deployments WHERE application_id = ? AND pr_number = ?')
      .get(applicationId, prNumber) as RawPreviewRow | undefined;
    return row ? toPreview(row) : null;
  }

  public findByDeploymentId(deploymentId: string): PreviewDeploymentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM preview_deployments WHERE deployment_id = ? LIMIT 1')
      .get(deploymentId) as RawPreviewRow | undefined;
    return row ? toPreview(row) : null;
  }

  public listByApplication(
    applicationId: string,
    options: { includeClosed?: boolean } = {},
  ): PreviewDeploymentRecord[] {
    const includeClosed = options.includeClosed ?? true;
    const rows = includeClosed
      ? (this.db
          .prepare(
            'SELECT * FROM preview_deployments WHERE application_id = ? ORDER BY updated_at DESC, pr_number DESC',
          )
          .all(applicationId) as unknown as RawPreviewRow[])
      : (this.db
          .prepare(
            `SELECT * FROM preview_deployments
             WHERE application_id = ? AND status != 'closed'
             ORDER BY updated_at DESC, pr_number DESC`,
          )
          .all(applicationId) as unknown as RawPreviewRow[]);
    return rows.map(toPreview);
  }

  public listActive(applicationId?: string): PreviewDeploymentRecord[] {
    if (applicationId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM preview_deployments
           WHERE application_id = ? AND status IN ('building', 'running')
           ORDER BY updated_at ASC`,
        )
        .all(applicationId) as unknown as RawPreviewRow[];
      return rows.map(toPreview);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM preview_deployments
         WHERE status IN ('building', 'running')
         ORDER BY updated_at ASC`,
      )
      .all() as unknown as RawPreviewRow[];
    return rows.map(toPreview);
  }

  public listProtectedReleaseIds(applicationId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT release_id FROM preview_deployments
         WHERE application_id = ? AND release_id IS NOT NULL AND status IN ('building', 'running')`,
      )
      .all(applicationId) as Array<{ release_id: string }>;
    return rows.map((r) => r.release_id);
  }

  public markStatus(
    id: string,
    status: PreviewDeploymentStatus,
    patch: {
      releaseId?: string | null;
      domainId?: string | null;
      hostname?: string | null;
      internalPort?: number | null;
      processKey?: string | null;
      lastError?: string | null;
    } = {},
  ): PreviewDeploymentRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Preview deployment', id);
    const now = new Date().toISOString();
    const closedAt = status === 'closed' ? (existing.closedAt ?? now) : null;

    this.db
      .prepare(
        `UPDATE preview_deployments
         SET status = ?, release_id = ?, domain_id = ?, hostname = ?,
             internal_port = ?, process_key = ?, last_error = ?,
             updated_at = ?, closed_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        patch.releaseId !== undefined ? patch.releaseId : existing.releaseId,
        patch.domainId !== undefined ? patch.domainId : existing.domainId,
        patch.hostname !== undefined ? patch.hostname : existing.hostname,
        patch.internalPort !== undefined ? patch.internalPort : existing.internalPort,
        patch.processKey !== undefined ? patch.processKey : existing.processKey,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        now,
        closedAt,
        id,
      );

    return this.findById(id)!;
  }

  public pruneClosedBefore(beforeIso: string): number {
    const res = this.db
      .prepare(
        `DELETE FROM preview_deployments
         WHERE status = 'closed' AND closed_at IS NOT NULL AND closed_at <= ?`,
      )
      .run(beforeIso);
    return Number(res.changes);
  }
}
