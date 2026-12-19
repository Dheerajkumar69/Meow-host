import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { ConflictError } from '@meowdeploy/shared';
import { withTransaction } from '../connection.js';

export type PortPurpose = 'app' | 'candidate' | 'preview' | 'service' | 'ingress';

export interface PortAllocationRecord {
  id: string;
  port: number;
  host: string;
  applicationId: string | null;
  deploymentId: string | null;
  purpose: PortPurpose;
  status: 'allocated' | 'released';
  allocatedAt: string;
  releasedAt: string | null;
}

interface RawPortRow {
  id: string;
  port: number;
  host: string;
  application_id: string | null;
  deployment_id: string | null;
  purpose: PortPurpose;
  status: 'allocated' | 'released';
  allocated_at: string;
  released_at: string | null;
}

function toPortAllocation(row: RawPortRow): PortAllocationRecord {
  return {
    id: row.id,
    port: Number(row.port),
    host: row.host,
    applicationId: row.application_id,
    deploymentId: row.deployment_id,
    purpose: row.purpose,
    status: row.status,
    allocatedAt: row.allocated_at,
    releasedAt: row.released_at,
  };
}

export class PortsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public allocateSpecific(input: {
    port: number;
    host?: string;
    applicationId?: string | null;
    deploymentId?: string | null;
    purpose: PortPurpose;
  }): PortAllocationRecord {
    const id = generateId('prt');
    const now = new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO port_allocations (id, port, host, application_id, deployment_id, purpose, status, allocated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'allocated', ?)`,
        )
        .run(
          id,
          input.port,
          input.host ?? '127.0.0.1',
          input.applicationId ?? null,
          input.deploymentId ?? null,
          input.purpose,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(`Port ${input.port} is already allocated.`);
      }
      throw err;
    }

    const row = this.db
      .prepare('SELECT * FROM port_allocations WHERE id = ?')
      .get(id) as unknown as RawPortRow;
    return toPortAllocation(row);
  }

  public allocateNextInRange(input: {
    rangeStart: number;
    rangeEnd: number;
    host?: string;
    applicationId?: string | null;
    deploymentId?: string | null;
    purpose: PortPurpose;
    skipPorts?: ReadonlySet<number>;
  }): PortAllocationRecord {
    return withTransaction(this.db, () => {
      const usedRows = this.db
        .prepare("SELECT port FROM port_allocations WHERE status = 'allocated'")
        .all() as Array<{ port: number }>;
      const used = new Set(usedRows.map((row) => Number(row.port)));

      for (let port = input.rangeStart; port <= input.rangeEnd; port += 1) {
        if (used.has(port) || input.skipPorts?.has(port)) continue;
        return this.allocateSpecific({
          port,
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.applicationId !== undefined ? { applicationId: input.applicationId } : {}),
          ...(input.deploymentId !== undefined ? { deploymentId: input.deploymentId } : {}),
          purpose: input.purpose,
        });
      }

      throw new ConflictError(
        `No available unprivileged ports remain in range ${input.rangeStart}-${input.rangeEnd}.`,
      );
    });
  }

  public releasePort(port: number): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "UPDATE port_allocations SET status = 'released', released_at = ? WHERE port = ? AND status = 'allocated'",
      )
      .run(now, port);
    return Number(res.changes);
  }

  public releaseByDeployment(deploymentId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "UPDATE port_allocations SET status = 'released', released_at = ? WHERE deployment_id = ? AND status = 'allocated'",
      )
      .run(now, deploymentId);
    return Number(res.changes);
  }

  public releaseByApplication(applicationId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "UPDATE port_allocations SET status = 'released', released_at = ? WHERE application_id = ? AND status = 'allocated'",
      )
      .run(now, applicationId);
    return Number(res.changes);
  }

  public findActiveByPort(port: number): PortAllocationRecord | null {
    const row = this.db
      .prepare("SELECT * FROM port_allocations WHERE port = ? AND status = 'allocated' LIMIT 1")
      .get(port) as RawPortRow | undefined;
    return row ? toPortAllocation(row) : null;
  }

  public findActiveByApplication(
    applicationId: string,
    purpose?: PortPurpose,
  ): PortAllocationRecord | null {
    const row = purpose
      ? (this.db
          .prepare(
            "SELECT * FROM port_allocations WHERE application_id = ? AND purpose = ? AND status = 'allocated' ORDER BY allocated_at DESC LIMIT 1",
          )
          .get(applicationId, purpose) as RawPortRow | undefined)
      : (this.db
          .prepare(
            "SELECT * FROM port_allocations WHERE application_id = ? AND status = 'allocated' ORDER BY allocated_at DESC LIMIT 1",
          )
          .get(applicationId) as RawPortRow | undefined);
    return row ? toPortAllocation(row) : null;
  }

  public listAllocated(): PortAllocationRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM port_allocations WHERE status = 'allocated' ORDER BY port ASC")
      .all() as unknown as RawPortRow[];
    return rows.map(toPortAllocation);
  }

  public promoteCandidatePort(applicationId: string, deploymentId: string): number {
    const res = this.db
      .prepare(
        "UPDATE port_allocations SET purpose = 'app' WHERE application_id = ? AND deployment_id = ? AND purpose = 'candidate' AND status = 'allocated'",
      )
      .run(applicationId, deploymentId);
    return Number(res.changes);
  }

  public releaseCandidatePorts(applicationId?: string): number {
    const now = new Date().toISOString();
    const res = applicationId
      ? this.db
          .prepare(
            "UPDATE port_allocations SET status = 'released', released_at = ? WHERE application_id = ? AND purpose = 'candidate' AND status = 'allocated'",
          )
          .run(now, applicationId)
      : this.db
          .prepare(
            "UPDATE port_allocations SET status = 'released', released_at = ? WHERE purpose = 'candidate' AND status = 'allocated'",
          )
          .run(now);
    return Number(res.changes);
  }

  public findActiveByDeployment(deploymentId: string): PortAllocationRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM port_allocations WHERE deployment_id = ? AND status = 'allocated' ORDER BY allocated_at DESC LIMIT 1",
      )
      .get(deploymentId) as RawPortRow | undefined;
    return row ? toPortAllocation(row) : null;
  }

  public releasePreviewPorts(applicationId?: string): number {
    const now = new Date().toISOString();
    const res = applicationId
      ? this.db
          .prepare(
            "UPDATE port_allocations SET status = 'released', released_at = ? WHERE application_id = ? AND purpose = 'preview' AND status = 'allocated'",
          )
          .run(now, applicationId)
      : this.db
          .prepare(
            "UPDATE port_allocations SET status = 'released', released_at = ? WHERE purpose = 'preview' AND status = 'allocated'",
          )
          .run(now);
    return Number(res.changes);
  }
}
