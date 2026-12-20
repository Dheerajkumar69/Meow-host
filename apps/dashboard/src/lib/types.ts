export type UserRole = 'owner' | 'admin' | 'developer' | 'read_only';
export type EnvironmentName = 'production' | 'preview' | 'development';
export type AppType = 'static' | 'server' | 'worker';
export type AppStatus = 'idle' | 'deploying' | 'running' | 'stopped' | 'degraded' | 'failed';
export type RestartPolicy = 'always' | 'on_failure' | 'never';
export type GitProvider = 'github' | 'gitlab' | 'bitbucket' | 'generic';
export type LogStream = 'stdout' | 'stderr' | 'system';
export type EnvScope = 'runtime' | 'build';
export type CapabilityStatus =
  | 'AVAILABLE'
  | 'AVAILABLE_WITH_CONFIGURATION'
  | 'BLOCKED_BY_ADMIN_PERMISSIONS'
  | 'UNSUPPORTED';

export type DeploymentState =
  | 'REQUESTED'
  | 'QUEUED'
  | 'FETCHING_SOURCE'
  | 'PREPARING_ENVIRONMENT'
  | 'INSTALLING_DEPENDENCIES'
  | 'BUILDING'
  | 'PREPARING_RELEASE'
  | 'STARTING_CANDIDATE'
  | 'HEALTH_CHECK'
  | 'PROMOTING'
  | 'READY'
  | 'FAILED'
  | 'CANCELLED'
  | 'ROLLING_BACK'
  | 'ROLLED_BACK'
  | 'STOPPED'
  | 'RESTARTING';

export const ACTIVE_DEPLOYMENT_STATES: ReadonlySet<DeploymentState> = new Set([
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
  'ROLLING_BACK',
  'RESTARTING',
]);

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  totpEnabled: boolean;
  failedLoginAttempts: number;
  lockedUntil: string | null;
  disabledAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SetupStatusResponse {
  initialized: boolean;
  setupTokenRequired: boolean;
  platformName: string;
}

export interface AuthMeResponse {
  user: PublicUser;
  permissions: string[];
  sessionId: string;
  authMethod: 'cookie' | 'bearer';
  csrfToken: string;
}

export interface HealthDetails {
  status: 'ok' | 'degraded';
  version: string;
  platformName: string;
  timestamp: string;
  uptimeSeconds: number;
  database: {
    ok: boolean;
    integrityErrors: string[];
    foreignKeyViolations: number;
  };
  runtime: {
    nodeVersion: string;
    platform: string;
    arch: string;
    rssBytes: number;
    heapUsedBytes: number;
    freeMemoryBytes: number;
  };
  modes: {
    securityMode: string;
    startupMode: string;
    ingressMode: string;
  };
  capabilities: {
    apiServer: 'AVAILABLE';
    database: 'AVAILABLE';
    authentication: 'AVAILABLE';
    processSupervisor: 'AVAILABLE' | 'UNSUPPORTED';
    runtimeManager: 'AVAILABLE' | 'UNSUPPORTED';
    buildCache: 'AVAILABLE' | 'UNSUPPORTED';
    deploymentEngine: 'AVAILABLE' | 'UNSUPPORTED';
    ingressProxy: 'AVAILABLE' | 'UNSUPPORTED';
    tlsListener: 'AVAILABLE' | 'AVAILABLE_WITH_CONFIGURATION' | 'UNSUPPORTED';
    privilegedPorts: 'BLOCKED_BY_ADMIN_PERMISSIONS';
    multiTenantIsolation: 'UNSUPPORTED' | 'AVAILABLE_WITH_CONFIGURATION';
  };
  counts: {
    users: number;
    projects: number;
    applications: number;
    domains: number;
  };
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  defaultEnvironment: EnvironmentName;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HealthCheckConfig {
  type: 'http' | 'tcp' | 'process' | 'command';
  path?: string;
  command?: string;
  intervalSeconds: number;
  timeoutSeconds: number;
  gracePeriodSeconds: number;
  retries: number;
}

export interface Application {
  id: string;
  projectId: string;
  slug: string;
  name: string;
  type: AppType;
  securityMode: string;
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
  status: AppStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Repository {
  id: string;
  applicationId: string;
  provider: GitProvider;
  remoteUrl: string;
  owner: string | null;
  name: string | null;
  defaultBranch: string;
  webhookToken: string;
  webhookPath: string;
  hasWebhookSecret: boolean;
  credentialId: string | null;
  autoDeploy: boolean;
  previewEnabled: boolean;
  previewBaseDomain: string | null;
  maxActivePreviews: number;
  reportCommitStatus: boolean;
  apiBaseUrl: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GitProviderInfo {
  provider: 'github' | 'gitlab' | 'bitbucket';
  defaultApiBaseUrl: string;
  requiredScopes: Array<{
    name: string;
    access: 'read' | 'write';
    purpose: string;
  }>;
  webhookSetup: {
    signatureHeader: string;
    eventHeader: string;
    deliveryHeader: string;
    recommendedEvents: string[];
    secretFormatNote: string;
  };
}

export interface GitCredentialMetadata {
  id: string;
  provider: GitProvider;
  label: string;
  username: string | null;
  scopes: string[];
  createdBy: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GitTokenVerification {
  valid: boolean;
  provider: GitProvider;
  username: string | null;
  displayName: string | null;
  scopes: string[];
  warning?: string;
  error?: string;
}

export interface RemoteRepositorySummary {
  externalId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  cloneUrl: string;
  htmlUrl: string;
  description: string | null;
  updatedAt: string | null;
}

export interface RemoteBranchSummary {
  name: string;
  commitSha: string | null;
  isProtected: boolean;
}

export interface WebhookEvent {
  id: string;
  provider: GitProvider;
  deliveryId: string;
  eventType: string;
  repositoryId: string | null;
  signatureValid: boolean;
  status: 'received' | 'processed' | 'ignored' | 'rejected' | 'failed';
  payloadSha256: string;
  errorMessage: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export interface PreviewDeployment {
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
  status: 'building' | 'running' | 'failed' | 'stopped' | 'cleaning_up' | 'closed';
  lastError: string | null;
  urlActive: boolean;
  url: string | null;
  routingNote: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface Deployment {
  id: string;
  applicationId: string;
  releaseId: string;
  environment: EnvironmentName;
  state: DeploymentState;
  sourceType: 'git' | 'archive' | 'cli' | 'rollback';
  commitSha: string | null;
  branch: string | null;
  commitMessage: string | null;
  authorName: string | null;
  prNumber: number | null;
  triggeredBy: string | null;
  configSnapshot: Record<string, unknown>;
  internalPort: number | null;
  healthCheckResult: Record<string, unknown> | null;
  errorMessage: string | null;
  exitCode: number | null;
  rollbackFromDeploymentId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentEvent {
  id: string;
  deploymentId: string;
  applicationId: string;
  fromState: DeploymentState | null;
  toState: DeploymentState;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface BuildLogLine {
  id?: string;
  deploymentId: string;
  sequence: number;
  stream: LogStream;
  line: string;
  createdAt: string;
}

export interface ReleaseInfo {
  releaseId: string;
  deploymentId: string | null;
  isCurrent: boolean;
  existsOnDisk: boolean;
  canRollback: boolean;
  state: string | null;
  sourceType: string | null;
  commitSha: string | null;
  branch: string | null;
  builtAt: string | null;
  createdAt: string | null;
}

export interface ManagedProcessStatus {
  appId: string;
  processRecordId: string;
  deploymentId: string | null;
  pid: number | null;
  processStartTime: string | null;
  status: 'starting' | 'running' | 'stopping' | 'stopped' | 'crashed';
  host: string;
  internalPort: number | null;
  restartCount: number;
  healthy: boolean | null;
  lastHealthCheck: {
    healthy: boolean;
    type: 'http' | 'tcp' | 'process' | 'command';
    statusCode?: number;
    durationMs: number;
    message: string;
    checkedAt: string;
  } | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  adopted: boolean;
  command: string[];
}

export interface ProcessRecord {
  id: string;
  applicationId: string;
  deploymentId: string | null;
  pid: number | null;
  processStartTime: string | null;
  command: string;
  internalPort: number | null;
  status: 'starting' | 'running' | 'stopping' | 'stopped' | 'crashed';
  restartCount: number;
  lastHealthStatus: string | null;
  lastHealthAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  updatedAt: string;
}

export interface AppProcessResponse {
  supervisorConnected: boolean;
  live: ManagedProcessStatus | null;
  latestRecord: ProcessRecord | null;
}

export interface RuntimeLogEntry {
  timestamp: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  component: string;
  message: string;
  fields?: Record<string, unknown>;
}

export type WsConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'unauthorized';

// ---- Part 10: Environment variables ----

export interface AppEnvironmentRecord {
  id: string;
  applicationId: string;
  name: EnvironmentName;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EnvVarMetadata {
  id: string;
  applicationId: string;
  environment: EnvironmentName;
  scope: EnvScope;
  key: string;
  isSecret: boolean;
  version: number;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnvVarInput {
  key: string;
  value: string;
  environment: EnvironmentName;
  scope: EnvScope;
  isSecret: boolean;
}

// ---- Part 10: Domains & Certificates ----

export interface DomainRecord {
  id: string;
  applicationId: string;
  hostname: string;
  environment: EnvironmentName;
  isPrimary: boolean;
  isWildcard: boolean;
  verificationToken: string | null;
  dnsStatus: 'pending' | 'verified' | 'failed';
  routingStatus: 'pending' | 'active' | 'inactive' | 'error';
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DnsVerificationResult {
  hostname: string;
  verificationRecordName: string;
  expectedToken: string | null;
  ownershipVerified: boolean;
  txtRecordsFound: string[];
  probeHostname: string;
  ipv4Addresses: string[];
  ipv6Addresses: string[];
  cnameTargets: string[];
  resolvesToHost: boolean;
  matchesExpectedIp: boolean | null;
  dnsStatus: 'verified' | 'failed';
  routingNote: string;
  checkedAt: string;
  errors: string[];
}

export interface CertificateRecord {
  id: string;
  domainId: string;
  hostname: string;
  provider: 'upstream' | 'acme_dns01' | 'manual';
  certPath: string | null;
  keyPath: string | null;
  issuer: string | null;
  status: 'pending' | 'active' | 'expiring' | 'expired' | 'failed';
  issuedAt: string | null;
  expiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PendingAcmeChallenge {
  txtRecordName: string;
  txtRecordValue: string;
  createdAt: string;
}

export interface CertificateExpirySummary {
  checked: number;
  expiring: string[];
  expired: string[];
  renewed: string[];
  renewalFailed: Array<{ domainId: string; hostname: string; error: string }>;
}

// ---- Part 10: Ingress & External Proxies ----

export interface IngressStatus {
  mode: 'user_space' | 'existing_proxy' | 'external';
  httpBound: boolean;
  tlsBound: boolean;
  httpsEnabled: boolean;
  upstreamTlsTerminated: boolean;
  httpAddress: { host: string; port: number } | null;
  tlsAddress: { host: string; port: number } | null;
  routeCount: number;
  proxyRouteCount: number;
  staticRouteCount: number;
  certificateCount: number;
  activeConnections: number;
  activeWebSockets: number;
  requestCount: number;
  errorCount: number;
  bytesIn: number;
  bytesOut: number;
  lastReloadAt: string | null;
  lastCertReloadAt: string | null;
}

export interface IngressRoute {
  id: string;
  domainId?: string;
  applicationId: string;
  hostname: string;
  isWildcard: boolean;
  kind: 'proxy' | 'static';
  targets?: Array<{ host: string; port: number; weight?: number }>;
  staticConfig?: { rootDir: string; spaFallback?: boolean };
}

export interface ExternalProxyReport {
  checkedAt: string;
  privilegedPortsAvailable: false;
  adapters: Array<{
    provider: 'caddy' | 'nginx' | 'traefik';
    installed: boolean;
    binaryPath: string | null;
    status: CapabilityStatus;
    writableConfigPaths: Array<{
      path: string;
      exists: boolean;
      writable: boolean;
      reason?: string;
    }>;
    details: string;
    adminInstructions?: string;
  }>;
  recommendedAction: string;
}

export interface ExternalProxyConfigResponse {
  provider: 'caddy' | 'nginx' | 'traefik';
  hostname: string;
  upstream: string;
  config: string;
}

export interface TlsCapabilityReport {
  checkedAt: string;
  httpsListenerBound: boolean;
  upstreamTlsTerminated: boolean;
  httpsEnabled: boolean;
  acmeDirectoryUrl: string;
  challenges: Array<{
    challenge: 'dns-01' | 'http-01' | 'tls-alpn-01' | 'upstream_tls';
    status: CapabilityStatus;
    details: string;
    adminInstructions?: string;
  }>;
}

// ---- Part 10: Runtimes, Build Cache & Detection ----

export interface HostPlatformInfo {
  os: string;
  arch: string;
  target: string;
  libc: 'glibc' | 'musl' | 'unknown';
  glibcVersion: string | null;
}

export interface ProbedTool {
  name: string;
  binary: string;
  available: boolean;
  path: string | null;
  version: string | null;
  rawOutput: string | null;
  error?: string;
}

export interface RuntimeSystemResponse {
  platform: HostPlatformInfo;
  adapters: Array<{
    runtimeName: 'node' | 'bun' | 'deno' | 'go' | 'python' | 'java';
    supportsOfficialDownload: boolean;
  }>;
  tools: Record<string, ProbedTool>;
}

export interface RuntimeRecord {
  id: string;
  runtimeName: string;
  version: string;
  arch: string;
  glibcMin: string | null;
  installPath: string;
  sha256: string | null;
  status: 'installing' | 'ready' | 'broken' | 'removing';
  installedAt: string;
  referencingApps: number;
}

export interface BuildCacheStats {
  entryCount: number;
  totalBytes: number;
  entries: Array<{
    key: string;
    createdAt: string;
    lastAccessedAt: string;
    sizeBytes: number;
    label?: string;
  }>;
}

export interface BuildCachePruneResult {
  removedCount: number;
  freedBytes: number;
  remainingCount: number;
  remainingBytes: number;
}

export interface DetectionResult {
  framework: string;
  appType: AppType;
  runtime: string;
  packageManager: string | null;
  lockfile: string | null;
  rootDirectory: string;
  installCommand: string[] | null;
  buildCommand: string[] | null;
  startCommand: string[] | null;
  outputDirectory: string | null;
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
  warnings: string[];
  compatibility: {
    status: 'AVAILABLE' | 'UNSUPPORTED' | 'MISSING_RUNTIME';
    requiredBinary: string | null;
    detectedVersion: string | null;
    reason: string;
  };
}

// ---- Part 10: Audit, Platform Logs, Settings, Startup, Sessions & TOTP ----

export interface AuditLogEntry {
  id: string;
  actorId: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  summary: string;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: string;
}

export interface PlatformLogsResponse {
  items: RuntimeLogEntry[];
  bufferSize: number;
  bufferCapacity: number;
}

export interface PlatformSettingItem {
  key: string;
  isEncrypted: boolean;
  updatedAt: string;
  value?: unknown;
  valueRedacted: boolean;
}

export interface StartupPersistenceReport {
  recommendedMode: 'systemd_user' | 'provider_startup' | 'crontab' | 'manual';
  canSurviveSshDisconnect: boolean;
  canSurviveDashboardRestart: boolean;
  canRecoverAfterReboot: boolean;
  lingerEnabled: boolean | null;
  systemdUserAvailable: boolean;
  systemdUserDirWritable: boolean;
  crontabAvailable: boolean;
  providerStartupConfigured: boolean;
  adapters: Array<{
    mode: 'systemd_user' | 'provider_startup' | 'crontab' | 'manual';
    status: CapabilityStatus;
    details: string;
    adminInstructions?: string;
  }>;
}

export interface SessionRecord {
  id: string;
  userId: string;
  label: string | null;
  kind: 'session' | 'api_token';
  ipAddress: string | null;
  userAgent: string | null;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface TotpSetupResponse {
  secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
}

// ---- Part 12: Jobs, Storage, Metrics, Notifications & Services ----

export interface ScheduledJob {
  id: string;
  applicationId: string | null;
  name: string;
  description: string | null;
  cronExpression: string;
  runAt: string | null;
  timezone: string;
  command: string[];
  timeoutMs: number;
  maxRetries: number;
  retryBackoffMs: number;
  enabled: boolean;
  overlapPolicy: 'skip' | 'queue';
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobExecution {
  id: string;
  jobId: string;
  status: 'running' | 'succeeded' | 'failed' | 'timed_out' | 'skipped';
  attempt: number;
  trigger: string;
  exitCode: number | null;
  durationMs: number | null;
  outputExcerpt: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface PersistentVolume {
  id: string;
  applicationId: string;
  name: string;
  relativePath: string;
  description: string | null;
  sizeBytes: number;
  lastMeasuredAt: string | null;
  createdAt: string;
}

export interface VolumeEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink';
  sizeBytes: number;
  modifiedAt: string;
}

export interface ResourceLimitsDisclosure {
  hardLimitsAvailable: false;
  cgroupEnforcement: 'UNSUPPORTED';
  note: string;
  activeProtections: string[];
}

export interface HostSwapInfo {
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface MountDiskUsage {
  path: string;
  device: string;
  mountPoint: string;
  fsType: string;
  totalBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface HostNetworkMetrics {
  rxBytes: number;
  txBytes: number;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  interfaces: Array<{
    name: string;
    rxBytes: number;
    txBytes: number;
  }>;
}

export interface HostGpuMetrics {
  index: number;
  name: string;
  utilizationPercent: number | null;
  memoryUtilizationPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  memoryUsedPercent: number | null;
  temperatureCelsius: number | null;
  powerDrawWatts: number | null;
  powerLimitWatts: number | null;
  fanSpeedPercent: number | null;
}

export interface HostMetricsSnapshot {
  timestamp: string;
  cpuPercent: number | null;
  cpuCores: number;
  cpuTempCelsius: number | null;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryAvailableBytes: number;
  memoryUsedPercent: number;
  swap: HostSwapInfo | null;
  loadAverage: [number, number, number];
  uptimeSeconds: number;
  processCount: number;
  disk: {
    path: string;
    totalBytes: number;
    freeBytes: number;
    availableBytes: number;
    usedBytes: number;
    usedPercent: number;
  } | null;
  disks: MountDiskUsage[];
  network: HostNetworkMetrics | null;
  gpus: HostGpuMetrics[];
  platformMemoryRssBytes: number;
}

export interface AppMetricsSnapshot {
  applicationId: string;
  timestamp: string;
  pid: number | null;
  status: string;
  healthy: string | null;
  cpuPercent: number | null;
  memoryRssBytes: number | null;
  threads: number | null;
  uptimeSeconds: number | null;
  restartCount: number;
  logBytes: number;
  lastDeployDurationMs: number | null;
}

export interface NotificationProvider {
  id: string;
  name: string;
  kind: 'webhook' | 'discord' | 'telegram' | 'email';
  events: string[];
  enabled: boolean;
  cooldownSeconds: number;
  lastSentAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceAdapterProbe {
  engine: 'sqlite' | 'postgres' | 'redis' | 'external';
  nativeStatus: CapabilityStatus;
  nativeMode: 'native_user_space' | 'external' | 'admin_provisioned';
  binaryPath: string | null;
  version: string | null;
  supportsExternal: boolean;
  details: string;
}

export interface ManagedService {
  id: string;
  applicationId: string | null;
  name: string;
  engine: 'sqlite' | 'postgres' | 'redis' | 'external';
  mode: 'native_user_space' | 'external' | 'admin_provisioned';
  status: 'stopped' | 'starting' | 'running' | 'failed' | 'unsupported';
  dataDir: string | null;
  internalPort: number | null;
  hasConnectionUrl: boolean;
  config: Record<string, unknown>;
  version: string | null;
  lastHealthStatus: string | null;
  lastHealthAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---- Part 13: Backups & Safe Updates ----

export type BackupKind = 'database' | 'volume' | 'full';
export type BackupStatus = 'creating' | 'verified' | 'failed' | 'restored';

export interface BackupRecord {
  id: string;
  kind: BackupKind;
  targetId: string | null;
  filePath: string;
  sizeBytes: number;
  sha256: string | null;
  status: BackupStatus;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface BackupListResponse {
  items: BackupRecord[];
  total: number;
  page: number;
  limit: number;
  encryptionKeyNotice: string;
}

export interface BackupVerifyResponse {
  ok: boolean;
  backup: BackupRecord;
  sha256: string;
  sizeBytes: number;
  errors: string[];
}

export interface BackupPruneResult {
  removed: Array<{ id: string; kind: BackupKind; filePath: string; reason: string }>;
  skipped: Array<{ id: string; kind: BackupKind; reason: string }>;
}

export interface UpdateStatusResponse {
  currentVersion: string;
  installLayout: 'versioned_release' | 'source_checkout';
  releasesDir: string;
  currentLinkPath: string;
  currentReleaseTarget: string | null;
  installedReleases: string[];
  previousRelease: string | null;
  canRollback: boolean;
  manifestConfigured: boolean;
  requireSignature: boolean;
  lastUpdate: {
    action: 'update' | 'rollback';
    fromVersion: string | null;
    toVersion: string;
    at: string;
    backupId: string | null;
    artifactSha256: string | null;
    signatureVerified: boolean;
  } | null;
}

export interface UpdateCheckResponse {
  configured: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  reason?: string;
  manifest: {
    version: string;
    artifactUrl: string;
    sha256: string;
    minNodeMajor?: number;
    releaseNotes?: string;
    publishedAt?: string;
    hasSignature: boolean;
  } | null;
}
