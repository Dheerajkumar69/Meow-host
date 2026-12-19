import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  createVerifiedDatabaseBackup,
  openDatabase,
  type DatabaseContext,
  type ManagedServiceRecord,
  type ServiceEngine,
  type ServiceMode,
} from '@meowdeploy/database';
import {
  assertPathWithinBase,
  assertSafeIdentifier,
  CapabilityError,
  NotFoundError,
  runSafeCommand,
  ValidationError,
  type CapabilityStatus,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';

export interface ServiceAdapterProbe {
  engine: ServiceEngine;
  nativeStatus: CapabilityStatus;
  nativeMode: ServiceMode;
  binaryPath: string | null;
  version: string | null;
  supportsExternal: boolean;
  details: string;
}

export interface ServiceHealthResult {
  healthy: boolean;
  status: string;
  message: string;
  checkedAt: string;
  sizeBytes?: number;
}

async function probeBinary(binary: string, versionArgs = ['--version']): Promise<{
  found: boolean;
  path: string | null;
  version: string | null;
}> {
  try {
    const whichRes = await runSafeCommand({
      command: 'which',
      args: [binary],
      timeoutMs: 3_000,
    });
    if (whichRes.exitCode !== 0 || !whichRes.stdout.trim()) {
      return { found: false, path: null, version: null };
    }
    const binPath = whichRes.stdout.trim().split('\n')[0]!;
    const verRes = await runSafeCommand({
      command: binPath,
      args: versionArgs,
      timeoutMs: 3_000,
    });
    const raw = (verRes.stdout || verRes.stderr).trim().split('\n')[0] ?? null;
    return { found: true, path: binPath, version: raw };
  } catch {
    return { found: false, path: null, version: null };
  }
}

function checkTcpPort(host: string, port: number, timeoutMs = 3_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export interface ServiceManagerOptions {
  homeDir: string;
  dbContext: DatabaseContext;
  eventBus: TypedEventBus<PlatformEventMap>;
  now?: () => Date;
}

export class ServiceManager {
  private readonly homeDir: string;
  private readonly servicesBaseDir: string;
  private readonly backupsDir: string;
  private readonly dbContext: DatabaseContext;
  private readonly eventBus: TypedEventBus<PlatformEventMap>;
  private readonly now: () => Date;

  constructor(options: ServiceManagerOptions) {
    this.homeDir = options.homeDir;
    this.servicesBaseDir = path.join(this.homeDir, 'services');
    this.backupsDir = path.join(this.homeDir, 'backups', 'services');
    this.dbContext = options.dbContext;
    this.eventBus = options.eventBus;
    this.now = options.now ?? (() => new Date());
  }

  public async probeAdapters(): Promise<ServiceAdapterProbe[]> {
    const [sqliteBin, pgBin, initdbBin, redisBin, valkeyBin] = await Promise.all([
      probeBinary('sqlite3', ['--version']),
      probeBinary('postgres', ['--version']),
      probeBinary('initdb', ['--version']),
      probeBinary('redis-server', ['--version']),
      probeBinary('valkey-server', ['--version']),
    ]);

    const pgReady = pgBin.found && initdbBin.found;
    const kvBin = valkeyBin.found ? valkeyBin : redisBin;

    return [
      {
        engine: 'sqlite',
        nativeStatus: 'AVAILABLE',
        nativeMode: 'native_user_space',
        binaryPath: sqliteBin.path ?? 'node:sqlite (built-in)',
        version: sqliteBin.version ?? `Node ${process.version} built-in sqlite`,
        supportsExternal: false,
        details: 'Creates a private 0600 WAL-mode SQLite file with PRAGMA quick_check health verification and verified online backups.',
      },
      {
        engine: 'postgres',
        nativeStatus: pgReady ? 'AVAILABLE_WITH_CONFIGURATION' : 'UNSUPPORTED',
        nativeMode: 'native_user_space',
        binaryPath: pgBin.path,
        version: pgBin.version,
        supportsExternal: true,
        details: pgReady
          ? 'PostgreSQL binaries detected on host. External encrypted connections are ready; native user-space provisioning requires explicit cluster configuration.'
          : 'PostgreSQL binaries (postgres, initdb) are not installed on this host. Connect an external or admin-provisioned PostgreSQL database instead.',
      },
      {
        engine: 'redis',
        nativeStatus: kvBin.found ? 'AVAILABLE_WITH_CONFIGURATION' : 'UNSUPPORTED',
        nativeMode: 'native_user_space',
        binaryPath: kvBin.path,
        version: kvBin.version,
        supportsExternal: true,
        details: kvBin.found
          ? `${valkeyBin.found ? 'Valkey' : 'Redis'} binary detected on host. External encrypted connections are ready; native user-space provisioning requires explicit configuration.`
          : 'Neither redis-server nor valkey-server is installed on this host. Connect an external or admin-provisioned instance instead.',
      },
      {
        engine: 'external',
        nativeStatus: 'AVAILABLE',
        nativeMode: 'external',
        binaryPath: null,
        version: null,
        supportsExternal: true,
        details: 'Stores an encrypted connection URL (AES-256-GCM) and verifies host:port TCP reachability without returning credentials to the browser.',
      },
    ];
  }

  public async createService(input: {
    name: string;
    engine: ServiceEngine;
    mode: ServiceMode;
    applicationId?: string | null;
    connectionUrl?: string | null;
  }): Promise<ManagedServiceRecord> {
    const safeName = assertSafeIdentifier(input.name.trim().toLowerCase(), 'service name');
    if (input.applicationId && !this.dbContext.repos.applications.findById(input.applicationId)) {
      throw new NotFoundError('Application', input.applicationId);
    }

    if (input.mode === 'external' || input.mode === 'admin_provisioned') {
      if (!input.connectionUrl || !input.connectionUrl.trim()) {
        throw new ValidationError('External or admin-provisioned services require a connection URL.');
      }
      let parsed: URL;
      try {
        parsed = new URL(input.connectionUrl.trim());
      } catch {
        throw new ValidationError('Connection URL could not be parsed.');
      }
      const svc = this.dbContext.repos.services.create({
        name: safeName,
        engine: input.engine,
        mode: input.mode,
        applicationId: input.applicationId ?? null,
        connectionUrl: parsed.toString(),
        status: 'stopped',
        config: {
          host: parsed.hostname,
          port: parsed.port ? Number.parseInt(parsed.port, 10) : null,
          protocol: parsed.protocol.replace(/:$/, ''),
        },
      });
      await this.checkHealth(svc.id);
      return this.dbContext.repos.services.findById(svc.id)!;
    }

    if (input.engine === 'sqlite') {
      fs.mkdirSync(this.servicesBaseDir, { recursive: true, mode: 0o700 });
      const dataDir = assertPathWithinBase(
        this.servicesBaseDir,
        path.join(this.servicesBaseDir, safeName),
      );
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dataDir, 0o700);
      const dbFile = assertPathWithinBase(dataDir, path.join(dataDir, `${safeName}.db`));

      const db = openDatabase(dbFile);
      try {
        const res = db.prepare('PRAGMA quick_check;').get() as { quick_check?: string } | undefined;
        if (res?.quick_check !== 'ok') {
          throw new Error(`SQLite quick_check failed: ${res?.quick_check ?? 'unknown'}`);
        }
      } finally {
        db.close();
      }
      fs.chmodSync(dbFile, 0o600);

      const svc = this.dbContext.repos.services.create({
        name: safeName,
        engine: 'sqlite',
        mode: 'native_user_space',
        applicationId: input.applicationId ?? null,
        dataDir,
        status: 'running',
        version: `Node ${process.version} node:sqlite`,
        config: { filePath: dbFile, journalMode: 'wal' },
      });
      const updated = this.dbContext.repos.services.updateState(svc.id, {
        lastHealthStatus: 'healthy',
        lastHealthAt: this.now().toISOString(),
        lastError: null,
      });
      this.emitStatus(updated);
      return updated;
    }

    // Native Postgres / Redis require host binaries and are honestly gated.
    const probes = await this.probeAdapters();
    const probe = probes.find((p) => p.engine === input.engine);
    if (!probe || probe.nativeStatus === 'UNSUPPORTED') {
      throw new CapabilityError(
        `service_${input.engine}_native`,
        probe?.details ??
          `Native user-space '${input.engine}' is not available on this host. Use mode 'external' instead.`,
      );
    }

    throw new CapabilityError(
      `service_${input.engine}_native`,
      `Host binary found (${probe.binaryPath}), but automated native ${input.engine} cluster initialization is not enabled in this build. Use mode 'external' or configure the service explicitly.`,
    );
  }

  public async checkHealth(serviceId: string): Promise<ServiceHealthResult> {
    const svc = this.dbContext.repos.services.findById(serviceId);
    if (!svc) throw new NotFoundError('Managed service', serviceId);
    const checkedAt = this.now().toISOString();

    if (svc.mode === 'native_user_space' && svc.engine === 'sqlite') {
      const filePath = typeof svc.config.filePath === 'string' ? svc.config.filePath : null;
      if (!filePath || !svc.dataDir || !fs.existsSync(filePath)) {
        const updated = this.dbContext.repos.services.updateState(svc.id, {
          status: 'failed',
          lastHealthStatus: 'unhealthy',
          lastHealthAt: checkedAt,
          lastError: 'SQLite database file is missing.',
        });
        this.emitStatus(updated);
        return { healthy: false, status: 'unhealthy', message: 'SQLite file is missing.', checkedAt };
      }

      try {
        assertPathWithinBase(this.servicesBaseDir, filePath);
        const db = openDatabase(filePath);
        try {
          const check = db.prepare('PRAGMA quick_check;').get() as { quick_check?: string } | undefined;
          if (check?.quick_check !== 'ok') {
            throw new Error(`PRAGMA quick_check returned '${check?.quick_check ?? 'unknown'}'.`);
          }
        } finally {
          db.close();
        }
        const sizeBytes = fs.statSync(filePath).size;
        const updated = this.dbContext.repos.services.updateState(svc.id, {
          status: 'running',
          lastHealthStatus: 'healthy',
          lastHealthAt: checkedAt,
          lastError: null,
        });
        this.emitStatus(updated);
        return {
          healthy: true,
          status: 'healthy',
          message: `SQLite quick_check OK (${sizeBytes} bytes).`,
          checkedAt,
          sizeBytes,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const updated = this.dbContext.repos.services.updateState(svc.id, {
          status: 'failed',
          lastHealthStatus: 'unhealthy',
          lastHealthAt: checkedAt,
          lastError: msg,
        });
        this.emitStatus(updated);
        return { healthy: false, status: 'unhealthy', message: msg, checkedAt };
      }
    }

    // External or admin-provisioned TCP reachability probe.
    const urlStr = this.dbContext.repos.services.getDecryptedConnectionUrl(svc.id);
    if (!urlStr) {
      return {
        healthy: false,
        status: 'unhealthy',
        message: 'No connection URL is stored for this service.',
        checkedAt,
      };
    }

    let host = '';
    let port = 0;
    try {
      const parsed = new URL(urlStr);
      host = parsed.hostname;
      port = parsed.port
        ? Number.parseInt(parsed.port, 10)
        : parsed.protocol.startsWith('postgres')
          ? 5432
          : parsed.protocol.startsWith('redis')
            ? 6379
            : parsed.protocol.startsWith('mysql')
              ? 3306
              : parsed.protocol.startsWith('mongodb')
                ? 27017
                : 0;
    } catch {
      return { healthy: false, status: 'unhealthy', message: 'Invalid stored connection URL.', checkedAt };
    }

    if (!host || !port) {
      return {
        healthy: false,
        status: 'unhealthy',
        message: 'Connection URL does not specify a TCP port to probe.',
        checkedAt,
      };
    }

    const ok = await checkTcpPort(host, port, 3_000);
    const updated = this.dbContext.repos.services.updateState(svc.id, {
      status: ok ? 'running' : 'failed',
      lastHealthStatus: ok ? 'healthy' : 'unhealthy',
      lastHealthAt: checkedAt,
      lastError: ok ? null : `TCP connection to ${host}:${port} failed.`,
    });
    this.emitStatus(updated);
    return {
      healthy: ok,
      status: ok ? 'healthy' : 'unhealthy',
      message: ok ? `TCP reachable at ${host}:${port}.` : `Cannot reach ${host}:${port}.`,
      checkedAt,
    };
  }

  public async backupSqliteService(serviceId: string): Promise<{
    path: string;
    sizeBytes: number;
    sha256: string;
  }> {
    const svc = this.dbContext.repos.services.findById(serviceId);
    if (!svc) throw new NotFoundError('Managed service', serviceId);
    if (svc.engine !== 'sqlite' || svc.mode !== 'native_user_space') {
      throw new ValidationError('Online file backups are supported only for native SQLite services.');
    }
    const filePath = typeof svc.config.filePath === 'string' ? svc.config.filePath : null;
    if (!filePath || !fs.existsSync(filePath)) {
      throw new ValidationError('SQLite database file is missing.');
    }
    assertPathWithinBase(this.servicesBaseDir, filePath);
    fs.mkdirSync(this.backupsDir, { recursive: true, mode: 0o700 });
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const outPath = path.join(this.backupsDir, `${svc.name}-${stamp}.db`);
    const db = openDatabase(filePath);
    try {
      const backup = await createVerifiedDatabaseBackup(db, outPath, this.homeDir);
      return { path: backup.path, sizeBytes: backup.sizeBytes, sha256: backup.sha256 };
    } finally {
      db.close();
    }
  }

  public deleteService(serviceId: string, deleteData = false): ManagedServiceRecord {
    const svc = this.dbContext.repos.services.findById(serviceId);
    if (!svc) throw new NotFoundError('Managed service', serviceId);
    this.dbContext.repos.services.delete(svc.id);
    if (deleteData && svc.dataDir && svc.mode === 'native_user_space') {
      try {
        const safeDir = assertPathWithinBase(this.servicesBaseDir, svc.dataDir);
        if (fs.existsSync(safeDir)) {
          fs.rmSync(safeDir, { recursive: true, force: true });
        }
      } catch {
        // Non-fatal cleanup error.
      }
    }
    return svc;
  }

  private emitStatus(svc: ManagedServiceRecord): void {
    this.eventBus.emit('service.status_changed', {
      serviceId: svc.id,
      applicationId: svc.applicationId,
      engine: svc.engine,
      status: svc.status,
      lastHealthStatus: svc.lastHealthStatus,
      timestamp: this.now().toISOString(),
    });
  }
}
