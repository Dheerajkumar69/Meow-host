import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackupService, UpdateManager } from '@meowdeploy/backup';
import { BuildCacheManager } from '@meowdeploy/build-engine';
import { CertificateManager } from '@meowdeploy/certificate-manager';
import { createDatabaseContext } from '@meowdeploy/database';
import { DeploymentEngine } from '@meowdeploy/deployment-engine';
import { DomainManager } from '@meowdeploy/domain-manager';
import { IngressProxyServer } from '@meowdeploy/ingress-manager';
import {
  BoundedLogBuffer,
  createLogger,
  FileLogSink,
  StreamLogSink,
} from '@meowdeploy/logging';
import { MetricsCollector, NotificationDispatcher } from '@meowdeploy/monitoring';
import {
  AgentClient,
  getAgentTokenPath,
  readExistingAgentToken,
} from '@meowdeploy/process-manager';
import { RuntimeManager } from '@meowdeploy/runtime-manager';
import { JobScheduler } from '@meowdeploy/scheduler';
import { loadKeyManagerFromConfig } from '@meowdeploy/security';
import {
  ensurePlatformDirectories,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer } from './app.js';
import { SERVER_VERSION } from './context.js';
import { resolveOrCreateSetupToken } from './security/setup-token.js';
import { GitAutomationService } from './services/git-automation.js';
import { ServiceManager } from './services/service-manager.js';

async function main(): Promise<void> {
  const config = loadPlatformConfig();
  const paths = ensurePlatformDirectories(config.homeDir);

  const logBuffer = new BoundedLogBuffer(config.logBufferSize);
  const fileSink = new FileLogSink(path.join(paths.logs, 'server.log'));
  const stdoutSink = new StreamLogSink(process.stdout);
  const logger = createLogger({
    level: config.logLevel,
    component: 'meowdeploy',
    buffer: logBuffer,
    sinks: [fileSink, stdoutSink],
  });

  const eventBus = new TypedEventBus<PlatformEventMap>({
    onError(event, error) {
      logger.error('event_bus.listener_error', {
        event,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const keyringPath = path.join(paths.encryption, 'keyring.json');
  const keyManager = loadKeyManagerFromConfig({
    keyringPath,
    allowCreate: true,
  });

  const dbContext = await createDatabaseContext({
    dbPath: paths.databaseFile,
    keyManager,
    backupDir: paths.databaseBackups,
    backupBaseDir: paths.root,
  });

  const isInitialized = dbContext.repos.users.count() > 0;
  const { setupToken, setupTokenFilePath } = resolveOrCreateSetupToken({
    config,
    isInitialized,
  });

  const agentToken = readExistingAgentToken(getAgentTokenPath(paths.agent));
  const supervisor =
    agentToken && fs.existsSync(paths.agentSocket)
      ? new AgentClient({ socketPath: paths.agentSocket, token: agentToken })
      : undefined;

  const runtimeManager = new RuntimeManager({
    homeDir: config.homeDir,
    runtimesRepo: dbContext.repos.runtimes,
  });
  const buildCache = new BuildCacheManager(config.homeDir);

  // Part 7: User-space ingress proxy, domain manager, and certificate manager.
  const ingressManager = new IngressProxyServer({
    mode: config.ingress.mode,
    host: config.ingress.host,
    port: config.ingress.port,
    tlsPort: config.ingress.tlsPort,
    maxBodySizeBytes: config.ingress.maxBodySizeBytes,
    requestTimeoutMs: config.ingress.requestTimeoutMs,
    rateLimitMaxPerMinute: config.ingress.rateLimitMaxPerMinute,
    trustUpstreamProxy: config.ingress.trustUpstreamProxy,
    trustedProxyCidrs: config.ingress.trustedProxyCidrs,
    upstreamTlsTerminated: config.ingress.upstreamTlsTerminated,
    logger,
    onReload(info) {
      eventBus.emit('ingress.reloaded', {
        ...info,
        timestamp: new Date().toISOString(),
      });
    },
  });

  const domainManager = new DomainManager({
    homeDir: config.homeDir,
    dbContext,
    eventBus,
    ingressPort: config.ingress.port,
    onRoutesChanged(routes) {
      ingressManager.reloadRoutes(routes);
    },
  });

  const certificateManager = new CertificateManager({
    homeDir: config.homeDir,
    dbContext,
    keyManager,
    eventBus,
    logger,
    upstreamTlsTerminated: config.ingress.upstreamTlsTerminated,
    isTlsListenerBound: () => ingressManager.getStatus().tlsBound,
    onCertificatesChanged(bundles) {
      ingressManager.reloadCertificates(bundles);
    },
  });

  const syncIngressRoutes = async () => {
    await domainManager.syncRoutes(ingressManager.getStatus().httpBound);
  };

  let gitAutomationRef: GitAutomationService | null = null;

  const deploymentEngine = new DeploymentEngine({
    homeDir: config.homeDir,
    dbContext,
    eventBus,
    logger,
    runtimeManager,
    buildCache,
    maxConcurrency: config.build.concurrency,
    buildTimeoutMs: config.build.defaultTimeoutMs,
    maxLogBytes: config.build.maxLogBytes,
    deploymentRetentionCount: config.deploymentRetentionCount,
    onReleasePromoted: () => syncIngressRoutes(),
    onDeploymentStateChanged: (payload) => gitAutomationRef?.reportDeploymentStatus(payload),
    onPreviewChanged: (appId, prNumber, status) =>
      gitAutomationRef?.handlePreviewChanged(appId, prNumber, status),
    ...(supervisor !== undefined ? { supervisor } : {}),
  });

  const gitAutomation = new GitAutomationService({
    dbContext,
    eventBus,
    logger,
    domainManager,
    ingressManager,
    syncIngressRoutes,
    cleanupPreviewExecutor: (appId, prNumber) => deploymentEngine.cleanupPreview(appId, prNumber),
    closedPreviewRetentionHours: config.git.closedPreviewRetentionHours,
  });
  gitAutomationRef = gitAutomation;
  gitAutomation.startReaper();

  // Part 12: Notifications, Metrics Collector, Job Scheduler & Service Manager.
  const notifications = new NotificationDispatcher({
    dbContext,
    eventBus,
    logger,
    defaultCooldownSeconds: config.monitoring.alertCooldownSeconds,
  });

  const metricsCollector = new MetricsCollector({
    homeDir: config.homeDir,
    dbContext,
    eventBus,
    logger,
    sampleIntervalMs: config.monitoring.sampleIntervalMs,
    historySize: config.monitoring.historySize,
    diskAlertThresholdPercent: config.monitoring.diskAlertThresholdPercent,
    onDiskThreshold: ({ usedPercent, threshold }) =>
      notifications.dispatch({
        eventType: 'disk.threshold',
        severity: usedPercent >= 95 ? 'critical' : 'warning',
        title: 'Disk usage threshold exceeded',
        summary: `Platform home volume is ${usedPercent}% full (threshold: ${threshold}%).`,
      }).then(() => undefined),
  });

  const scheduler = new JobScheduler({
    homeDir: config.homeDir,
    dbContext,
    eventBus,
    logger,
    tickIntervalMs: config.scheduler.tickIntervalMs,
    maxConcurrentJobs: config.scheduler.maxConcurrentJobs,
    maxQueuedPerJob: config.scheduler.maxQueuedPerJob,
    executionRetentionCount: config.scheduler.executionRetentionCount,
    onJobFailed: (payload) =>
      notifications.dispatch({
        eventType: 'job.failed',
        severity: 'warning',
        title: `Scheduled job '${payload.jobName}' ${payload.status}`,
        summary: payload.errorMessage ?? `Exit code: ${payload.exitCode ?? 'unknown'}`,
        resourceId: payload.jobId,
      }).then(() => undefined),
  });

  const serviceManager = new ServiceManager({
    homeDir: config.homeDir,
    dbContext,
    eventBus,
  });

  // Part 13: Unified Backup Service & Safe Update Manager.
  const backupService = new BackupService({
    homeDir: config.homeDir,
    dbContext,
    platformVersion: SERVER_VERSION,
    logger,
    eventBus,
    maxArchiveBytes: config.backup.maxArchiveBytes,
    maxArchiveEntries: config.backup.maxArchiveEntries,
  });

  const updateManager = new UpdateManager({
    homeDir: config.homeDir,
    currentVersion: SERVER_VERSION,
    manifestUrl: config.updates.manifestUrl,
    publicKeyPem: config.updates.publicKeyPem,
    requireSignature: config.updates.requireSignature,
    backupService,
    logger,
  });

  let autoBackupTimer: NodeJS.Timeout | null = null;
  if (config.backup.autoBackupIntervalHours > 0) {
    const intervalMs = config.backup.autoBackupIntervalHours * 3_600_000;
    autoBackupTimer = setInterval(() => {
      void backupService
        .createDatabaseBackup({ notes: 'Scheduled automatic database backup' })
        .then(() =>
          backupService.applyRetention({
            keepDatabase: config.backup.retentionDatabaseCount,
            keepVolume: config.backup.retentionVolumeCount,
            keepFull: config.backup.retentionFullCount,
          }),
        )
        .catch((err) => {
          logger.error('backup.auto_failed', {
            message: err instanceof Error ? err.message : String(err),
          });
        });
    }, intervalMs);
    autoBackupTimer.unref();
  }

  // Wire event bus alert hooks (redacted, cooldown-deduplicated).
  eventBus.on('deployment.state_changed', (ev) => {
    if (ev.to === 'FAILED') {
      void notifications.dispatch({
        eventType: 'deployment.failed',
        severity: 'warning',
        title: 'Deployment failed',
        summary: ev.reason ?? `Deployment ${ev.deploymentId} failed for app ${ev.appId}.`,
        resourceId: ev.appId,
      });
    }
  });
  eventBus.on('process.state_changed', (ev) => {
    if (ev.status === 'crashed') {
      void notifications.dispatch({
        eventType: 'process.crashed',
        severity: 'critical',
        title: 'Application process crashed',
        summary: `Application ${ev.appId} exited unexpectedly (code: ${ev.exitCode ?? 'unknown'}).`,
        resourceId: ev.appId,
      });
    }
  });
  eventBus.on('process.health_changed', (ev) => {
    if (!ev.healthy) {
      void notifications.dispatch({
        eventType: 'health.failed',
        severity: 'warning',
        title: 'Application health check failing',
        summary: ev.message ?? `Health check failed for app ${ev.appId}.`,
        resourceId: ev.appId,
      });
    }
  });
  eventBus.on('certificate.expiring', (ev) => {
    void notifications.dispatch({
      eventType: 'certificate.expiring',
      severity: ev.daysRemaining <= 7 ? 'critical' : 'warning',
      title: `TLS certificate expiring for ${ev.hostname}`,
      summary: `Certificate expires in ${ev.daysRemaining} day(s) (${ev.expiresAt}).`,
      resourceId: ev.domainId,
    });
  });

  metricsCollector.start();
  scheduler.start();

  const recovery = deploymentEngine.recoverAbandonedDeployments();
  if (
    recovery.markedFailed.length > 0 ||
    recovery.finalizedReady.length > 0 ||
    recovery.candidatePortsReleased > 0
  ) {
    logger.info('deployment.recovery_completed', { ...recovery });
  }

  // Start user-space ingress when configured and load initial routes/TLS bundles.
  let ingressStatus = ingressManager.getStatus();
  if (config.ingress.mode === 'user_space') {
    ingressStatus = await ingressManager.start();
  }
  const initialCerts = certificateManager.loadActiveTlsBundles();
  if (initialCerts.length > 0) {
    const certLoad = ingressManager.reloadCertificates(initialCerts);
    logger.info('certificates.loaded', {
      loaded: certLoad.loaded,
      rejected: certLoad.rejected.length,
    });
  }
  await syncIngressRoutes();
  certificateManager.startScheduler();

  const defaultDashboardDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../dashboard/dist',
  );
  const envDashboardDir = process.env.MEOWDEPLOY_DASHBOARD_DIR?.trim();
  const dashboardDistDir = envDashboardDir
    ? path.resolve(envDashboardDir)
    : fs.existsSync(path.join(defaultDashboardDir, 'index.html'))
      ? defaultDashboardDir
      : undefined;

  const server = await createServer({
    config,
    dbContext,
    keyManager,
    logger,
    eventBus,
    runtimeManager,
    buildCache,
    deploymentExecutor: deploymentEngine,
    ingressManager,
    domainManager,
    certificateManager,
    syncIngressRoutes,
    gitAutomation,
    scheduler,
    metricsCollector,
    notifications,
    serviceManager,
    backupService,
    updateManager,
    ...(dashboardDistDir !== undefined ? { dashboardDistDir } : {}),
    ...(setupToken !== undefined ? { setupToken } : {}),
    ...(setupTokenFilePath !== undefined ? { setupTokenFilePath } : {}),
    ...(supervisor !== undefined ? { supervisor } : {}),
  });

  const address = await server.app.listen({
    host: config.server.host,
    port: config.server.port,
  });

  logger.info('server.started', {
    address,
    ingressAddress: ingressStatus.httpAddress,
    ingressTlsAddress: ingressStatus.tlsAddress,
    securityMode: config.securityMode,
    startupMode: config.startupMode,
    initialized: isInitialized,
    setupTokenRequired: setupToken !== undefined,
    ...(setupTokenFilePath ? { setupTokenFilePath } : {}),
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutting_down', { signal });
    try {
      if (autoBackupTimer) clearInterval(autoBackupTimer);
      await scheduler.stop();
      metricsCollector.stop();
      gitAutomation.stopReaper();
      certificateManager.stopScheduler();
      await deploymentEngine.shutdown();
      await ingressManager.stop();
      await server.close();
      eventBus.removeAllListeners();
      dbContext.close();
      logger.info('server.stopped', { signal });
      logger.close();
      process.exit(0);
    } catch (err) {
      logger.error('server.shutdown_failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      logger.close();
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`Fatal server startup error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
