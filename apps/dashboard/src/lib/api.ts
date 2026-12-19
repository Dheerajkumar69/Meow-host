import { ApiError, parseApiErrorPayload } from './api-error';
import { getCsrfToken, isMutatingMethod } from './csrf';
import type {
  AppEnvironmentRecord,
  AppMetricsSnapshot,
  AppProcessResponse,
  Application,
  AuditLogEntry,
  AuthMeResponse,
  BackupKind,
  BackupListResponse,
  BackupPruneResult,
  BackupRecord,
  BackupVerifyResponse,
  BuildCachePruneResult,
  BuildCacheStats,
  BuildLogLine,
  CertificateExpirySummary,
  CertificateRecord,
  Deployment,
  DeploymentEvent,
  DetectionResult,
  DnsVerificationResult,
  DomainRecord,
  EnvironmentName,
  EnvScope,
  EnvVarInput,
  EnvVarMetadata,
  ExternalProxyConfigResponse,
  ExternalProxyReport,
  GitCredentialMetadata,
  GitProvider,
  GitProviderInfo,
  GitTokenVerification,
  HealthDetails,
  HostMetricsSnapshot,
  IngressRoute,
  IngressStatus,
  JobExecution,
  ManagedService,
  NotificationProvider,
  Paginated,
  PendingAcmeChallenge,
  PersistentVolume,
  PlatformLogsResponse,
  PlatformSettingItem,
  PreviewDeployment,
  Project,
  PublicUser,
  ReleaseInfo,
  RemoteBranchSummary,
  RemoteRepositorySummary,
  Repository,
  ResourceLimitsDisclosure,
  RestartPolicy,
  RuntimeLogEntry,
  RuntimeRecord,
  RuntimeSystemResponse,
  ScheduledJob,
  ServiceAdapterProbe,
  SessionRecord,
  SetupStatusResponse,
  StartupPersistenceReport,
  TlsCapabilityReport,
  TotpSetupResponse,
  UpdateCheckResponse,
  UpdateStatusResponse,
  UserRole,
  VolumeEntry,
  WebhookEvent,
} from './types';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

type UnauthorizedHandler = () => void;
let onUnauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  onUnauthorizedHandler = handler;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (isMutatingMethod(method)) {
    const csrf = getCsrfToken();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
    }
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Could not reach the MeowDeploy server. Check your connection and try again.',
    });
  }

  const contentType = response.headers.get('content-type') ?? '';
  let parsedBody: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    const apiErr = parseApiErrorPayload(response.status, parsedBody);
    if (
      response.status === 401 &&
      !path.startsWith('/api/v1/auth/login') &&
      !path.startsWith('/api/v1/auth/setup') &&
      !path.startsWith('/api/v1/auth/me')
    ) {
      onUnauthorizedHandler?.();
    }
    throw apiErr;
  }

  return parsedBody as T;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export const api = {
  // Auth
  getSetupStatus(signal?: AbortSignal) {
    return apiRequest<SetupStatusResponse>('/api/v1/auth/setup-status', { signal });
  },
  setupOwner(input: {
    email: string;
    displayName: string;
    password: string;
    setupToken?: string;
  }) {
    return apiRequest<{ user: PublicUser; csrfToken: string }>('/api/v1/auth/setup', {
      method: 'POST',
      body: input,
    });
  },
  login(input: {
    email: string;
    password: string;
    totpCode?: string;
    recoveryCode?: string;
  }) {
    return apiRequest<{ user: PublicUser; csrfToken: string }>('/api/v1/auth/login', {
      method: 'POST',
      body: input,
    });
  },
  logout() {
    return apiRequest<{ ok: true }>('/api/v1/auth/logout', { method: 'POST' });
  },
  getMe(signal?: AbortSignal) {
    return apiRequest<AuthMeResponse>('/api/v1/auth/me', { signal });
  },

  // Health & Overview
  getHealthDetails(signal?: AbortSignal) {
    return apiRequest<HealthDetails>('/api/v1/health/details', { signal });
  },

  // Projects
  listProjects(params: { page?: number; limit?: number } = {}, signal?: AbortSignal) {
    return apiRequest<Paginated<Project>>(
      `/api/v1/projects${buildQuery({ page: params.page, limit: params.limit })}`,
      { signal },
    );
  },
  getProject(id: string, signal?: AbortSignal) {
    return apiRequest<{ project: Project }>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      signal,
    });
  },
  createProject(input: {
    slug: string;
    name: string;
    description?: string | null;
    defaultEnvironment: EnvironmentName;
  }) {
    return apiRequest<{ project: Project }>('/api/v1/projects', {
      method: 'POST',
      body: input,
    });
  },
  updateProject(
    id: string,
    input: {
      name?: string;
      description?: string | null;
      defaultEnvironment?: EnvironmentName;
    },
  ) {
    return apiRequest<{ project: Project }>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },
  deleteProject(id: string) {
    return apiRequest<{ ok: true }>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Applications
  listApps(
    params: { page?: number; limit?: number; projectId?: string } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<Paginated<Application>>(
      `/api/v1/apps${buildQuery({
        page: params.page,
        limit: params.limit,
        projectId: params.projectId,
      })}`,
      { signal },
    );
  },
  getApp(id: string, signal?: AbortSignal) {
    return apiRequest<{ application: Application }>(`/api/v1/apps/${encodeURIComponent(id)}`, {
      signal,
    });
  },
  createApp(input: {
    projectId: string;
    slug: string;
    name: string;
    type: 'static' | 'server' | 'worker';
    rootDirectory?: string;
    installCommand?: string | null;
    buildCommand?: string | null;
    startCommand?: string | null;
    outputDirectory?: string | null;
    restartPolicy?: RestartPolicy;
    maxRestarts?: number;
    healthCheck?: {
      type?: 'http' | 'tcp' | 'process' | 'command';
      path?: string;
    };
  }) {
    return apiRequest<{ application: Application }>('/api/v1/apps', {
      method: 'POST',
      body: input,
    });
  },
  updateApp(
    id: string,
    input: {
      name?: string;
      rootDirectory?: string;
      installCommand?: string | null;
      buildCommand?: string | null;
      startCommand?: string | null;
      outputDirectory?: string | null;
      restartPolicy?: RestartPolicy;
      maxRestarts?: number;
      healthCheck?: {
        type?: 'http' | 'tcp' | 'process' | 'command';
        path?: string;
      };
    },
  ) {
    return apiRequest<{ application: Application }>(`/api/v1/apps/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },
  deleteApp(id: string) {
    return apiRequest<{ ok: true }>(`/api/v1/apps/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Repository link
  getAppRepository(appId: string, signal?: AbortSignal) {
    return apiRequest<{ repository: Repository | null }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/repository`,
      { signal },
    );
  },
  upsertAppRepository(
    appId: string,
    input: {
      remoteUrl: string;
      defaultBranch: string;
      credentialId?: string | null;
      autoDeploy: boolean;
      previewEnabled?: boolean;
      previewBaseDomain?: string | null;
      maxActivePreviews?: number;
      reportCommitStatus?: boolean;
      apiBaseUrl?: string | null;
    },
  ) {
    return apiRequest<{ repository: Repository }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/repository`,
      { method: 'PUT', body: input },
    );
  },
  deleteAppRepository(appId: string) {
    return apiRequest<{ ok: true }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/repository`,
      { method: 'DELETE' },
    );
  },

  // ---- Part 11: Git providers, credentials, webhooks & PR previews ----
  listGitProviders(signal?: AbortSignal) {
    return apiRequest<{ items: GitProviderInfo[] }>('/api/v1/git/providers', { signal });
  },
  listGitCredentials(provider?: GitProvider, signal?: AbortSignal) {
    return apiRequest<{ items: GitCredentialMetadata[] }>(
      `/api/v1/git/credentials${buildQuery({ provider })}`,
      { signal },
    );
  },
  createGitCredential(input: {
    provider: GitProvider;
    label: string;
    username?: string | null;
    secret: string;
    scopes?: string[];
    apiBaseUrl?: string | null;
    verify?: boolean;
  }) {
    return apiRequest<{
      credential: GitCredentialMetadata;
      verification: GitTokenVerification | null;
    }>('/api/v1/git/credentials', { method: 'POST', body: input });
  },
  verifyGitCredential(id: string, apiBaseUrl?: string | null) {
    return apiRequest<GitTokenVerification>(
      `/api/v1/git/credentials/${encodeURIComponent(id)}/verify`,
      { method: 'POST', body: apiBaseUrl ? { apiBaseUrl } : {} },
    );
  },
  deleteGitCredential(id: string) {
    return apiRequest<{ ok: true }>(
      `/api/v1/git/credentials/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  },
  listCredentialRepositories(
    credentialId: string,
    params: { search?: string; page?: number; perPage?: number; apiBaseUrl?: string } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<{
      items: RemoteRepositorySummary[];
      page: number;
      perPage: number;
      hasMore: boolean;
    }>(
      `/api/v1/git/credentials/${encodeURIComponent(credentialId)}/repositories${buildQuery({
        search: params.search,
        page: params.page,
        perPage: params.perPage,
        apiBaseUrl: params.apiBaseUrl,
      })}`,
      { signal },
    );
  },
  listAppBranches(appId: string, signal?: AbortSignal) {
    return apiRequest<{
      source: 'api' | 'git_ls_remote';
      items: RemoteBranchSummary[];
    }>(`/api/v1/apps/${encodeURIComponent(appId)}/repository/branches`, { signal });
  },
  rotateWebhookSecret(appId: string) {
    return apiRequest<{
      webhookSecret: string;
      webhookPath: string;
      provider: GitProvider;
    }>(`/api/v1/apps/${encodeURIComponent(appId)}/repository/webhook/rotate-secret`, {
      method: 'POST',
    });
  },
  rotateWebhookToken(appId: string) {
    return apiRequest<{ webhookToken: string; webhookPath: string }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/repository/webhook/rotate-token`,
      { method: 'POST' },
    );
  },
  listAppWebhookEvents(
    appId: string,
    params: { page?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<Paginated<WebhookEvent>>(
      `/api/v1/apps/${encodeURIComponent(appId)}/webhooks/events${buildQuery({
        page: params.page,
        limit: params.limit,
      })}`,
      { signal },
    );
  },
  listAppPreviews(appId: string, includeClosed = true, signal?: AbortSignal) {
    return apiRequest<{ items: PreviewDeployment[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/previews${buildQuery({
        includeClosed: includeClosed ? 'true' : 'false',
      })}`,
      { signal },
    );
  },
  redeployAppPreview(appId: string, prNumber: number) {
    return apiRequest<{ deploymentId: string; releaseId: string; state: string }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/previews/${prNumber}/redeploy`,
      { method: 'POST' },
    );
  },
  cleanupAppPreview(appId: string, prNumber: number) {
    return apiRequest<{
      cleaned: boolean;
      processStopped: boolean;
      releaseRemoved: boolean;
      removedDomains: string[];
    }>(`/api/v1/apps/${encodeURIComponent(appId)}/previews/${prNumber}`, {
      method: 'DELETE',
    });
  },

  // Process control & logs
  getAppProcess(appId: string, signal?: AbortSignal) {
    return apiRequest<AppProcessResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/process`,
      { signal },
    );
  },
  startApp(appId: string) {
    return apiRequest<{ process: unknown; deploymentId?: string; state?: string }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/start`,
      { method: 'POST' },
    );
  },
  stopApp(appId: string) {
    return apiRequest<{ process: unknown }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/stop`,
      { method: 'POST' },
    );
  },
  restartApp(appId: string) {
    return apiRequest<{ process: unknown }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/restart`,
      { method: 'POST' },
    );
  },
  getAppProcessLogs(appId: string, limit = 200, signal?: AbortSignal) {
    return apiRequest<{ items: RuntimeLogEntry[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/process/logs${buildQuery({ limit })}`,
      { signal },
    );
  },

  // Deployments & Releases
  listDeployments(
    params: { page?: number; limit?: number; applicationId?: string; state?: string } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<Paginated<Deployment>>(
      `/api/v1/deployments${buildQuery({
        page: params.page,
        limit: params.limit,
        applicationId: params.applicationId,
        state: params.state,
      })}`,
      { signal },
    );
  },
  listAppDeployments(
    appId: string,
    params: { page?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<Paginated<Deployment>>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deployments${buildQuery({
        page: params.page,
        limit: params.limit,
      })}`,
      { signal },
    );
  },
  getDeployment(id: string, signal?: AbortSignal) {
    return apiRequest<{ deployment: Deployment }>(
      `/api/v1/deployments/${encodeURIComponent(id)}`,
      { signal },
    );
  },
  getDeploymentEvents(id: string, signal?: AbortSignal) {
    return apiRequest<{ items: DeploymentEvent[] }>(
      `/api/v1/deployments/${encodeURIComponent(id)}/events`,
      { signal },
    );
  },
  getDeploymentLogs(
    id: string,
    params: { afterSequence?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<{ items: BuildLogLine[] }>(
      `/api/v1/deployments/${encodeURIComponent(id)}/logs${buildQuery({
        afterSequence: params.afterSequence ?? 0,
        limit: params.limit ?? 500,
      })}`,
      { signal },
    );
  },
  triggerDeployment(
    appId: string,
    input: { environment?: EnvironmentName; branch?: string; commitSha?: string } = {},
  ) {
    return apiRequest<{ deploymentId: string; releaseId: string; state: string }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deployments`,
      { method: 'POST', body: input },
    );
  },
  cancelDeployment(id: string) {
    return apiRequest<{ deploymentId: string; state: string }>(
      `/api/v1/deployments/${encodeURIComponent(id)}/cancel`,
      { method: 'POST' },
    );
  },
  retryDeployment(id: string) {
    return apiRequest<{ deploymentId: string; releaseId: string; state: string }>(
      `/api/v1/deployments/${encodeURIComponent(id)}/retry`,
      { method: 'POST' },
    );
  },
  rollbackDeployment(id: string) {
    return apiRequest<{ deploymentId: string; releaseId: string; state: string }>(
      `/api/v1/deployments/${encodeURIComponent(id)}/rollback`,
      { method: 'POST' },
    );
  },
  listAppReleases(appId: string, signal?: AbortSignal) {
    return apiRequest<{ items: ReleaseInfo[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/releases`,
      { signal },
    );
  },

  // ---- Part 10: Environment variables ----
  listAppEnvironments(appId: string, signal?: AbortSignal) {
    return apiRequest<{ items: AppEnvironmentRecord[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/environments`,
      { signal },
    );
  },
  listAppEnv(
    appId: string,
    params: { environment?: EnvironmentName; scope?: EnvScope } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<{ items: EnvVarMetadata[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/env${buildQuery({
        environment: params.environment,
        scope: params.scope,
      })}`,
      { signal },
    );
  },
  setAppEnv(appId: string, input: EnvVarInput) {
    return apiRequest<{ variable: EnvVarMetadata }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/env`,
      { method: 'PUT', body: input },
    );
  },
  bulkSetAppEnv(appId: string, variables: EnvVarInput[]) {
    return apiRequest<{ items: EnvVarMetadata[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/env/bulk`,
      { method: 'POST', body: { variables } },
    );
  },
  deleteAppEnv(appId: string, environment: EnvironmentName, scope: EnvScope, key: string) {
    return apiRequest<{ ok: true }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/env/${encodeURIComponent(environment)}/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    );
  },

  // ---- Part 10: Domains & Certificates ----
  listDomains(signal?: AbortSignal) {
    return apiRequest<{ items: DomainRecord[] }>('/api/v1/domains', { signal });
  },
  listAppDomains(appId: string, signal?: AbortSignal) {
    return apiRequest<{ items: DomainRecord[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/domains`,
      { signal },
    );
  },
  attachDomain(
    appId: string,
    input: { hostname: string; environment: EnvironmentName; isPrimary: boolean },
  ) {
    return apiRequest<{ domain: DomainRecord }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/domains`,
      { method: 'POST', body: input },
    );
  },
  setPrimaryDomain(domainId: string) {
    return apiRequest<{ domain: DomainRecord }>(
      `/api/v1/domains/${encodeURIComponent(domainId)}/primary`,
      { method: 'POST' },
    );
  },
  verifyDomain(domainId: string) {
    return apiRequest<{ domain: DomainRecord; verification: DnsVerificationResult }>(
      `/api/v1/domains/${encodeURIComponent(domainId)}/verify`,
      { method: 'POST' },
    );
  },
  deleteDomain(domainId: string) {
    return apiRequest<{ ok: true }>(`/api/v1/domains/${encodeURIComponent(domainId)}`, {
      method: 'DELETE',
    });
  },
  listCertificates(signal?: AbortSignal) {
    return apiRequest<{ items: CertificateRecord[] }>('/api/v1/certificates', { signal });
  },
  getDomainCertificate(domainId: string, signal?: AbortSignal) {
    return apiRequest<{
      certificate: CertificateRecord | null;
      pendingChallenge: PendingAcmeChallenge | null;
    }>(`/api/v1/domains/${encodeURIComponent(domainId)}/certificate`, { signal });
  },
  configureDomainCertificate(
    domainId: string,
    body:
      | { provider: 'upstream'; issuer?: string }
      | { provider: 'manual'; certPem: string; keyPem: string }
      | {
          provider: 'acme_dns01';
          email: string;
          directoryUrl?: string;
          dnsProvider:
            | { providerType: 'cloudflare'; apiToken: string; zoneId: string }
            | { providerType: 'webhook'; createUrl: string; deleteUrl: string; authToken?: string }
            | { providerType: 'manual' };
        },
  ) {
    return apiRequest<{
      mode: 'upstream' | 'issued' | 'pending_manual_dns';
      certificate: CertificateRecord;
      pendingChallenge?: PendingAcmeChallenge;
    }>(`/api/v1/domains/${encodeURIComponent(domainId)}/certificate`, {
      method: 'POST',
      body,
    });
  },
  finalizeDomainCertificate(domainId: string) {
    return apiRequest<{ certificate: CertificateRecord }>(
      `/api/v1/domains/${encodeURIComponent(domainId)}/certificate/finalize`,
      { method: 'POST' },
    );
  },
  renewDomainCertificate(domainId: string) {
    return apiRequest<{ certificate: CertificateRecord }>(
      `/api/v1/domains/${encodeURIComponent(domainId)}/certificate/renew`,
      { method: 'POST' },
    );
  },
  deleteDomainCertificate(domainId: string) {
    return apiRequest<{ ok: true }>(
      `/api/v1/domains/${encodeURIComponent(domainId)}/certificate`,
      { method: 'DELETE' },
    );
  },
  checkCertificateExpiries(autoRenew = true) {
    return apiRequest<CertificateExpirySummary>('/api/v1/certificates/check-expiries', {
      method: 'POST',
      body: { autoRenew },
    });
  },

  // ---- Part 10: Ingress & External Proxies ----
  getIngressStatus(signal?: AbortSignal) {
    return apiRequest<IngressStatus>('/api/v1/ingress/status', { signal });
  },
  listIngressRoutes(signal?: AbortSignal) {
    return apiRequest<{ items: IngressRoute[] }>('/api/v1/ingress/routes', { signal });
  },
  reloadIngress() {
    return apiRequest<{ ok: true; status: IngressStatus }>('/api/v1/ingress/reload', {
      method: 'POST',
    });
  },
  getExternalProxies(signal?: AbortSignal) {
    return apiRequest<ExternalProxyReport>('/api/v1/ingress/external-proxies', { signal });
  },
  renderExternalProxyConfig(
    params: {
      provider: 'caddy' | 'nginx' | 'traefik';
      hostname: string;
      enableHttps: boolean;
      tlsEmail?: string;
    },
    signal?: AbortSignal,
  ) {
    return apiRequest<ExternalProxyConfigResponse>(
      `/api/v1/ingress/external-proxies/config${buildQuery({
        provider: params.provider,
        hostname: params.hostname,
        enableHttps: params.enableHttps ? 'true' : 'false',
        tlsEmail: params.tlsEmail,
      })}`,
      { signal },
    );
  },
  getTlsCapabilities(signal?: AbortSignal) {
    return apiRequest<TlsCapabilityReport>('/api/v1/ingress/tls-capabilities', { signal });
  },

  // ---- Part 10: Runtimes, Build Cache & Detection ----
  getRuntimeSystem(signal?: AbortSignal) {
    return apiRequest<RuntimeSystemResponse>('/api/v1/runtimes/system', { signal });
  },
  listRuntimes(signal?: AbortSignal) {
    return apiRequest<{ platform: RuntimeSystemResponse['platform']; items: RuntimeRecord[] }>(
      '/api/v1/runtimes',
      { signal },
    );
  },
  installRuntime(input: { runtimeName: RuntimeSystemResponse['adapters'][number]['runtimeName']; version: string }) {
    return apiRequest<RuntimeRecord>('/api/v1/runtimes/install', {
      method: 'POST',
      body: input,
    });
  },
  removeRuntime(id: string) {
    return apiRequest<{ ok: true }>(`/api/v1/runtimes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  getBuildCache(signal?: AbortSignal) {
    return apiRequest<BuildCacheStats>('/api/v1/build-cache', { signal });
  },
  pruneBuildCache(input: { maxTotalBytes?: number; maxAgeMs?: number; keepCount?: number }) {
    return apiRequest<BuildCachePruneResult>('/api/v1/build-cache/prune', {
      method: 'POST',
      body: input,
    });
  },
  detectAppFramework(appId: string, rootDirectory?: string) {
    return apiRequest<DetectionResult>(`/api/v1/apps/${encodeURIComponent(appId)}/detect`, {
      method: 'POST',
      body: rootDirectory ? { rootDirectory } : {},
    });
  },

  // ---- Part 10: Audit & Platform Logs ----
  listAuditLogs(
    params: {
      page?: number;
      limit?: number;
      actorId?: string;
      resourceType?: string;
      action?: string;
    } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<Paginated<AuditLogEntry>>(
      `/api/v1/audit${buildQuery({
        page: params.page,
        limit: params.limit,
        actorId: params.actorId,
        resourceType: params.resourceType,
        action: params.action,
      })}`,
      { signal },
    );
  },
  listPlatformLogs(
    params: {
      level?: 'debug' | 'info' | 'warn' | 'error';
      component?: string;
      search?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ) {
    return apiRequest<PlatformLogsResponse>(
      `/api/v1/logs${buildQuery({
        level: params.level,
        component: params.component,
        search: params.search,
        limit: params.limit,
      })}`,
      { signal },
    );
  },

  // ---- Part 10: Settings & Startup Persistence ----
  listSettings(signal?: AbortSignal) {
    return apiRequest<{ items: PlatformSettingItem[] }>('/api/v1/settings', { signal });
  },
  setSetting(key: string, input: { value: unknown; encrypted: boolean }) {
    return apiRequest<{ key: string; isEncrypted: boolean }>(
      `/api/v1/settings/${encodeURIComponent(key)}`,
      { method: 'PUT', body: input },
    );
  },
  deleteSetting(key: string) {
    return apiRequest<{ ok: true }>(`/api/v1/settings/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    });
  },
  getStartupCapabilities(signal?: AbortSignal) {
    return apiRequest<StartupPersistenceReport>('/api/v1/system/startup', { signal });
  },

  // ---- Part 10: Users & Account Security ----
  listUsers(signal?: AbortSignal) {
    return apiRequest<{ items: PublicUser[] }>('/api/v1/users', { signal });
  },
  createUser(input: { email: string; displayName: string; password: string; role: UserRole }) {
    return apiRequest<{ user: PublicUser }>('/api/v1/users', { method: 'POST', body: input });
  },
  updateUser(
    id: string,
    input: { displayName?: string; role?: UserRole; disabled?: boolean },
  ) {
    return apiRequest<{ user: PublicUser }>(`/api/v1/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },
  changePassword(input: {
    currentPassword: string;
    newPassword: string;
    revokeOtherSessions: boolean;
  }) {
    return apiRequest<{ ok: true; revokedOtherSessions: number }>('/api/v1/auth/password', {
      method: 'POST',
      body: input,
    });
  },
  listSessions(signal?: AbortSignal) {
    return apiRequest<{ items: SessionRecord[] }>('/api/v1/auth/sessions', { signal });
  },
  revokeSession(id: string) {
    return apiRequest<{ ok: true }>(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  createApiToken(input: { label: string; expiresInDays: number }) {
    return apiRequest<{ token: string; session: SessionRecord }>('/api/v1/auth/tokens', {
      method: 'POST',
      body: input,
    });
  },
  setupTotp(currentPassword: string) {
    return apiRequest<TotpSetupResponse>('/api/v1/auth/totp/setup', {
      method: 'POST',
      body: { currentPassword },
    });
  },
  verifyTotp(code: string) {
    return apiRequest<{ totpEnabled: true }>('/api/v1/auth/totp/verify', {
      method: 'POST',
      body: { code },
    });
  },
  disableTotp(input: { currentPassword: string; totpCode?: string; recoveryCode?: string }) {
    return apiRequest<{ totpEnabled: false }>('/api/v1/auth/totp/disable', {
      method: 'POST',
      body: input,
    });
  },

  // ---- Part 12: Jobs, Storage, Metrics, Notifications & Services ----
  listJobs(applicationId?: string, signal?: AbortSignal) {
    return apiRequest<{ items: ScheduledJob[] }>(
      `/api/v1/jobs${buildQuery({ applicationId })}`,
      { signal },
    );
  },
  createJob(input: {
    applicationId?: string | null;
    name: string;
    description?: string | null;
    cronExpression?: string;
    runAt?: string | null;
    timezone: string;
    command: string[];
    timeoutMs?: number;
    maxRetries?: number;
    overlapPolicy?: 'skip' | 'queue';
    enabled?: boolean;
  }) {
    return apiRequest<{ job: ScheduledJob }>('/api/v1/jobs', { method: 'POST', body: input });
  },
  updateJob(id: string, input: Partial<Pick<ScheduledJob, 'enabled' | 'cronExpression' | 'timezone' | 'overlapPolicy' | 'maxRetries' | 'timeoutMs'>>) {
    return apiRequest<{ job: ScheduledJob }>(`/api/v1/jobs/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },
  deleteJob(id: string) {
    return apiRequest<{ ok: true }>(`/api/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  runJobNow(id: string) {
    return apiRequest<{ execution: JobExecution }>(`/api/v1/jobs/${encodeURIComponent(id)}/run`, {
      method: 'POST',
    });
  },
  listJobExecutions(id: string, params: { page?: number; limit?: number } = {}, signal?: AbortSignal) {
    return apiRequest<Paginated<JobExecution>>(
      `/api/v1/jobs/${encodeURIComponent(id)}/executions${buildQuery(params)}`,
      { signal },
    );
  },
  listAppStorage(appId: string, signal?: AbortSignal) {
    return apiRequest<{ sharedDir: string; items: PersistentVolume[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/storage`,
      { signal },
    );
  },
  createAppVolume(appId: string, input: { name: string; relativePath: string; description?: string | null }) {
    return apiRequest<{ volume: PersistentVolume }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/storage`,
      { method: 'POST', body: input },
    );
  },
  measureAppVolume(appId: string, volumeId: string) {
    return apiRequest<{ volume: PersistentVolume; fileCount: number; dirCount: number; truncated: boolean }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/storage/${encodeURIComponent(volumeId)}/measure`,
      { method: 'POST' },
    );
  },
  listVolumeEntries(appId: string, volumeId: string, signal?: AbortSignal) {
    return apiRequest<{ relativePath: string; entries: VolumeEntry[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/storage/${encodeURIComponent(volumeId)}/entries`,
      { signal },
    );
  },
  deleteAppVolume(appId: string, volumeId: string, deleteFiles = false) {
    return apiRequest<{ ok: true; filesDeleted: boolean }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/storage/${encodeURIComponent(volumeId)}${buildQuery({ deleteFiles: deleteFiles ? 'true' : 'false' })}`,
      { method: 'DELETE' },
    );
  },
  getHostMetrics(signal?: AbortSignal) {
    return apiRequest<{
      latest: HostMetricsSnapshot;
      history: HostMetricsSnapshot[];
      limits: ResourceLimitsDisclosure;
    }>('/api/v1/metrics/host', { signal });
  },
  getAppMetrics(appId: string, signal?: AbortSignal) {
    return apiRequest<{
      latest: AppMetricsSnapshot | null;
      history: AppMetricsSnapshot[];
      limits: ResourceLimitsDisclosure;
    }>(`/api/v1/metrics/apps/${encodeURIComponent(appId)}`, { signal });
  },
  listNotifications(signal?: AbortSignal) {
    return apiRequest<{ eventTypes: string[]; items: NotificationProvider[] }>(
      '/api/v1/notifications',
      { signal },
    );
  },
  createNotification(input: {
    name: string;
    kind: NotificationProvider['kind'];
    events: string[];
    enabled?: boolean;
    cooldownSeconds?: number;
    config: Record<string, unknown>;
  }) {
    return apiRequest<{ provider: NotificationProvider }>('/api/v1/notifications', {
      method: 'POST',
      body: input,
    });
  },
  updateNotification(id: string, input: { enabled?: boolean; events?: string[]; cooldownSeconds?: number }) {
    return apiRequest<{ provider: NotificationProvider }>(
      `/api/v1/notifications/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: input },
    );
  },
  deleteNotification(id: string) {
    return apiRequest<{ ok: true }>(`/api/v1/notifications/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  testNotification(id: string) {
    return apiRequest<{ sent: boolean; error?: string; skippedReason?: string }>(
      `/api/v1/notifications/${encodeURIComponent(id)}/test`,
      { method: 'POST' },
    );
  },
  listServiceAdapters(signal?: AbortSignal) {
    return apiRequest<{ items: ServiceAdapterProbe[] }>('/api/v1/services/adapters', { signal });
  },
  listServices(applicationId?: string, signal?: AbortSignal) {
    return apiRequest<{ items: ManagedService[] }>(
      `/api/v1/services${buildQuery({ applicationId })}`,
      { signal },
    );
  },
  createService(input: {
    name: string;
    engine: ManagedService['engine'];
    mode: ManagedService['mode'];
    applicationId?: string | null;
    connectionUrl?: string | null;
  }) {
    return apiRequest<{ service: ManagedService }>('/api/v1/services', {
      method: 'POST',
      body: input,
    });
  },
  checkServiceHealth(id: string) {
    return apiRequest<{ healthy: boolean; status: string; message: string; checkedAt: string; sizeBytes?: number }>(
      `/api/v1/services/${encodeURIComponent(id)}/health`,
      { method: 'POST' },
    );
  },
  backupService(id: string) {
    return apiRequest<{ path: string; sizeBytes: number; sha256: string }>(
      `/api/v1/services/${encodeURIComponent(id)}/backup`,
      { method: 'POST' },
    );
  },
  deleteService(id: string, deleteData = false) {
    return apiRequest<{ ok: true }>(
      `/api/v1/services/${encodeURIComponent(id)}${buildQuery({ deleteData: deleteData ? 'true' : 'false' })}`,
      { method: 'DELETE' },
    );
  },

  // ---- Part 13: Backups & Safe Updates ----

  listBackups(params?: { kind?: BackupKind; page?: number; limit?: number }, signal?: AbortSignal) {
    return apiRequest<BackupListResponse>(
      `/api/v1/backups${buildQuery({
        kind: params?.kind,
        page: params?.page,
        limit: params?.limit,
      })}`,
      { signal },
    );
  },
  createBackup(input: {
    kind: BackupKind;
    applicationId?: string;
    volumeId?: string;
    notes?: string;
    includeVolumes?: boolean;
    includeConfig?: boolean;
    includeCertificates?: boolean;
  }) {
    return apiRequest<{ backup: BackupRecord; warning?: string }>('/api/v1/backups', {
      method: 'POST',
      body: input,
    });
  },
  verifyBackup(id: string) {
    return apiRequest<BackupVerifyResponse>(
      `/api/v1/backups/${encodeURIComponent(id)}/verify`,
      { method: 'POST' },
    );
  },
  restoreBackup(id: string, createSafetyBackup = true) {
    return apiRequest<{
      backup: BackupRecord;
      restoredPath: string;
      safetyBackupId: string | null;
    }>(`/api/v1/backups/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: { confirm: true, createSafetyBackup },
    });
  },
  pruneBackups(input?: {
    keepDatabase?: number;
    keepVolume?: number;
    keepFull?: number;
    maxAgeDays?: number;
  }) {
    return apiRequest<BackupPruneResult>('/api/v1/backups/prune', {
      method: 'POST',
      body: input ?? {},
    });
  },
  deleteBackup(id: string, force = false) {
    return apiRequest<{ ok: true }>(
      `/api/v1/backups/${encodeURIComponent(id)}${buildQuery({ force: force ? 'true' : 'false' })}`,
      { method: 'DELETE' },
    );
  },
  exportBackupsMetadata(signal?: AbortSignal) {
    return apiRequest<Record<string, unknown>>('/api/v1/backups/export', { signal });
  },
  getUpdateStatus(signal?: AbortSignal) {
    return apiRequest<UpdateStatusResponse>('/api/v1/updates/status', { signal });
  },
  checkForUpdates(manifestUrl?: string) {
    return apiRequest<UpdateCheckResponse>('/api/v1/updates/check', {
      method: 'POST',
      body: manifestUrl ? { manifestUrl } : {},
    });
  },
  rollbackUpdate() {
    return apiRequest<{
      fromVersion: string | null;
      toVersion: string;
      releasePath: string;
      restartRequired: true;
    }>('/api/v1/updates/rollback', {
      method: 'POST',
      body: { confirm: true },
    });
  },
};
