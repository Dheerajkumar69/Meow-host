import fs from 'node:fs';
import path from 'node:path';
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
import {
  AgentClient,
  getAgentTokenPath,
  readExistingAgentToken,
} from '@meowdeploy/process-manager';
import { RuntimeManager } from '@meowdeploy/runtime-manager';
import { loadKeyManagerFromConfig } from '@meowdeploy/security';
import {
  ensurePlatformDirectories,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { createServer } from './app.js';
import { resolveOrCreateSetupToken } from './security/setup-token.js';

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
    ...(supervisor !== undefined ? { supervisor } : {}),
  });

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
