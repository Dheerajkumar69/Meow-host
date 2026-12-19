import net from 'node:net';
import type { PortAllocationRecord, PortPurpose, PortsRepository } from '@meowdeploy/database';
import {
  ConflictError,
  MAX_PORT,
  MIN_UNPRIVILEGED_PORT,
  ValidationError,
} from '@meowdeploy/shared';

export function isLocalPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < MIN_UNPRIVILEGED_PORT || port > MAX_PORT) {
      resolve(false);
      return;
    }

    const server = net.createServer();
    let settled = false;

    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve(available);
    };

    server.once('error', () => {
      finish(false);
    });

    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => finish(true));
    });
  });
}

export interface PortAllocatorOptions {
  portsRepo: PortsRepository;
  rangeStart: number;
  rangeEnd: number;
  defaultHost?: string;
}

export class PortAllocator {
  private readonly portsRepo: PortsRepository;
  public readonly rangeStart: number;
  public readonly rangeEnd: number;
  public readonly defaultHost: string;

  constructor(options: PortAllocatorOptions) {
    if (
      !Number.isInteger(options.rangeStart) ||
      !Number.isInteger(options.rangeEnd) ||
      options.rangeStart < MIN_UNPRIVILEGED_PORT ||
      options.rangeEnd > MAX_PORT ||
      options.rangeStart >= options.rangeEnd
    ) {
      throw new ValidationError(
        `Invalid unprivileged port range ${options.rangeStart}-${options.rangeEnd}. Must be within ${MIN_UNPRIVILEGED_PORT}-${MAX_PORT}.`,
      );
    }

    this.portsRepo = options.portsRepo;
    this.rangeStart = options.rangeStart;
    this.rangeEnd = options.rangeEnd;
    this.defaultHost = options.defaultHost ?? '127.0.0.1';
  }

  public async allocate(input: {
    applicationId?: string | null;
    deploymentId?: string | null;
    purpose: PortPurpose;
    host?: string;
    preferredPort?: number;
    maxAttempts?: number;
  }): Promise<PortAllocationRecord> {
    const host = input.host ?? this.defaultHost;
    const maxAttempts = input.maxAttempts ?? 16;

    if (input.preferredPort !== undefined) {
      if (
        !Number.isInteger(input.preferredPort) ||
        input.preferredPort < MIN_UNPRIVILEGED_PORT ||
        input.preferredPort > MAX_PORT
      ) {
        throw new ValidationError(
          `Port ${input.preferredPort} must be an unprivileged port (${MIN_UNPRIVILEGED_PORT}-${MAX_PORT}).`,
        );
      }

      const available = await isLocalPortAvailable(host, input.preferredPort);
      if (!available) {
        throw new ConflictError(`Preferred port ${host}:${input.preferredPort} is already in use.`);
      }
      return this.portsRepo.allocateSpecific({
        port: input.preferredPort,
        host,
        applicationId: input.applicationId ?? null,
        deploymentId: input.deploymentId ?? null,
        purpose: input.purpose,
      });
    }

    const unavailablePorts = new Set<number>();

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const dbAllocated = new Set(this.portsRepo.listAllocated().map((row) => row.port));

      let candidate: number | null = null;
      for (let port = this.rangeStart; port <= this.rangeEnd; port += 1) {
        if (dbAllocated.has(port) || unavailablePorts.has(port)) continue;
        const available = await isLocalPortAvailable(host, port);
        if (available) {
          candidate = port;
          break;
        }
        unavailablePorts.add(port);
      }

      if (candidate === null) {
        throw new ConflictError(
          `No available unprivileged ports remain in range ${this.rangeStart}-${this.rangeEnd}.`,
        );
      }

      try {
        return this.portsRepo.allocateSpecific({
          port: candidate,
          host,
          applicationId: input.applicationId ?? null,
          deploymentId: input.deploymentId ?? null,
          purpose: input.purpose,
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          unavailablePorts.add(candidate);
          continue;
        }
        throw err;
      }
    }

    throw new ConflictError(
      `Failed to allocate a conflict-free port after ${maxAttempts} attempts.`,
    );
  }

  public release(port: number): number {
    return this.portsRepo.releasePort(port);
  }

  public releaseByApplication(applicationId: string): number {
    return this.portsRepo.releaseByApplication(applicationId);
  }

  public releaseByDeployment(deploymentId: string): number {
    return this.portsRepo.releaseByDeployment(deploymentId);
  }

  public promoteCandidate(applicationId: string, deploymentId: string): number {
    return this.portsRepo.promoteCandidatePort(applicationId, deploymentId);
  }

  /**
   * Releases DB-allocated ports that are no longer owned by any live managed process.
   */
  public reconcileOrphanedPorts(activePorts: ReadonlySet<number>, purposes?: ReadonlySet<PortPurpose>): number {
    let released = 0;
    for (const row of this.portsRepo.listAllocated()) {
      if (purposes && !purposes.has(row.purpose)) continue;
      if (!activePorts.has(row.port)) {
        released += this.portsRepo.releasePort(row.port);
      }
    }
    return released;
  }
}
