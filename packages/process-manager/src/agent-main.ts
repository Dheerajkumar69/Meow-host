import path from 'node:path';
import { createDatabaseContext } from '@meowdeploy/database';
import {
  BoundedLogBuffer,
  createLogger,
  FileLogSink,
  StreamLogSink,
} from '@meowdeploy/logging';
import { loadKeyManagerFromConfig } from '@meowdeploy/security';
import {
  ensurePlatformDirectories,
  loadPlatformConfig,
  TypedEventBus,
  type PlatformEventMap,
} from '@meowdeploy/shared';
import { AgentServer } from './agent-server.js';
import { getAgentTokenPath, loadOrCreateAgentToken } from './ipc.js';
import { PortAllocator } from './port-allocator.js';
import { ProcessSupervisor } from './supervisor.js';

async function main(): Promise<void> {
  const config = loadPlatformConfig();
  const paths = ensurePlatformDirectories(config.homeDir);

  const logBuffer = new BoundedLogBuffer(config.logBufferSize);
  const fileSink = new FileLogSink(path.join(paths.logs, 'agent.log'));
  const stdoutSink = new StreamLogSink(process.stdout);
  const logger = createLogger({
    level: config.logLevel,
    component: 'meowdeploy-agent',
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

  const keyManager = loadKeyManagerFromConfig({
    keyringPath: path.join(paths.encryption, 'keyring.json'),
    allowCreate: true,
  });

  const dbContext = await createDatabaseContext({
    dbPath: paths.databaseFile,
    keyManager,
    backupDir: paths.databaseBackups,
    backupBaseDir: paths.root,
  });

  const portAllocator = new PortAllocator({
    portsRepo: dbContext.repos.ports,
    rangeStart: config.appPortRange.start,
    rangeEnd: config.appPortRange.end,
    defaultHost: '127.0.0.1',
  });

  const supervisor = new ProcessSupervisor({
    processesRepo: dbContext.repos.processes,
    portAllocator,
    logger,
    eventBus,
    resolveSlotKey(record) {
      if (record.deploymentId) {
        const preview = dbContext.repos.previews.findByDeploymentId(record.deploymentId);
        if (preview?.processKey) {
          return preview.processKey;
        }
      }
      return record.applicationId;
    },
  });

  const recovery = await supervisor.recover();
  logger.info('agent.recovery_complete', {
    adoptedCount: recovery.adopted.length,
    staleMarkedCount: recovery.staleMarked.length,
    portsReleased: recovery.portsReleased,
  });

  const tokenPath = getAgentTokenPath(paths.agent);
  const token = loadOrCreateAgentToken(tokenPath);
  const stopAppsDefault = process.env.MEOWDEPLOY_STOP_APPS_ON_SHUTDOWN === 'true';

  let shuttingDown = false;
  let agentServer: AgentServer | null = null;

  const shutdown = async (signal: string, stopApps = stopAppsDefault) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('agent.shutting_down', { signal, stopApps });
    try {
      await agentServer?.close();
      await supervisor.shutdown({ stopApps });
      eventBus.removeAllListeners();
      dbContext.close();
      logger.info('agent.stopped', { signal, stopApps });
      logger.close();
      process.exit(0);
    } catch (err) {
      logger.error('agent.shutdown_failed', {
        message: err instanceof Error ? err.message : String(err),
      });
      logger.close();
      process.exit(1);
    }
  };

  agentServer = new AgentServer({
    socketPath: paths.agentSocket,
    token,
    supervisor,
    logger,
    onShutdownRequested: (stopApps) => shutdown('IPC_SHUTDOWN', stopApps),
  });

  await agentServer.listen();

  process.on('SIGINT', () => void shutdown('SIGINT', stopAppsDefault));
  process.on('SIGTERM', () => void shutdown('SIGTERM', stopAppsDefault));
}

main().catch((err) => {
  process.stderr.write(`Fatal agent startup error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
