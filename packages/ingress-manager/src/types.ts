import type { CapabilityStatus } from '@meowdeploy/shared';

export interface UpstreamTarget {
  host: string;
  port: number;
  weight?: number;
}

export interface StaticRouteConfig {
  rootDir: string;
  allowedBaseDir: string;
  spaFallback?: boolean;
  customHeaders?: Record<string, string>;
  cacheControl?: string;
  immutableAssetCacheControl?: string;
  custom404Page?: string;
  custom500Page?: string;
}

export interface IngressRoute {
  id: string;
  domainId?: string;
  applicationId: string;
  hostname: string;
  isWildcard: boolean;
  kind: 'proxy' | 'static';
  targets?: UpstreamTarget[];
  staticConfig?: StaticRouteConfig;
  maxBodySizeBytes?: number;
  requestTimeoutMs?: number;
  rateLimitMaxPerMinute?: number;
  customHeaders?: Record<string, string>;
}

export interface TlsCertificateBundle {
  hostname: string;
  isWildcard: boolean;
  certPem: string;
  keyPem: string;
}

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

export type ExternalProxyProvider = 'caddy' | 'nginx' | 'traefik';

export interface ExternalProxyConfigPathStatus {
  path: string;
  exists: boolean;
  writable: boolean;
  reason?: string;
}

export interface ExternalProxyAdapterStatus {
  provider: ExternalProxyProvider;
  installed: boolean;
  binaryPath: string | null;
  status: CapabilityStatus;
  writableConfigPaths: ExternalProxyConfigPathStatus[];
  details: string;
  adminInstructions?: string;
}

export interface ExternalProxyReport {
  checkedAt: string;
  privilegedPortsAvailable: false;
  adapters: ExternalProxyAdapterStatus[];
  recommendedAction: string;
}

export interface ExternalProxyConfigRenderOptions {
  hostname: string;
  isWildcard?: boolean;
  upstreamHost: string;
  upstreamPort: number;
  tlsEmail?: string;
  enableHttps?: boolean;
  maxBodySizeBytes?: number;
}
