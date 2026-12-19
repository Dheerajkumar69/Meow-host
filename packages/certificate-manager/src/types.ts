import type { CapabilityStatus } from '@meowdeploy/shared';
import type { DnsResolverFn } from '@meowdeploy/security';

export type Dns01ProviderType = 'cloudflare' | 'webhook' | 'manual';

export type Dns01Credentials =
  | {
      providerType: 'cloudflare';
      apiToken: string;
      zoneId: string;
    }
  | {
      providerType: 'webhook';
      createUrl: string;
      deleteUrl: string;
      authToken?: string;
    }
  | {
      providerType: 'manual';
    };

export interface CertificateValidationResult {
  valid: boolean;
  hostnameMatches: boolean;
  keyMatches: boolean;
  expired: boolean;
  notYetValid: boolean;
  expiringSoon: boolean;
  issuer: string;
  subject: string;
  subjectAltNames: string[];
  fingerprint256: string;
  issuedAt: string;
  expiresAt: string;
  daysRemaining: number;
  errors: string[];
}

export interface PendingAcmeOrder {
  domainId: string;
  hostname: string;
  directoryUrl: string;
  orderUrl: string;
  finalizeUrl: string;
  authorizationUrl: string;
  challengeUrl: string;
  challengeToken: string;
  txtRecordName: string;
  txtRecordValue: string;
  privateKeyPemEnc: string;
  createdAt: string;
}

export interface TlsChallengeCapability {
  challenge: 'dns-01' | 'http-01' | 'tls-alpn-01' | 'upstream_tls';
  status: CapabilityStatus;
  details: string;
  adminInstructions?: string;
}

export interface TlsCapabilityReport {
  checkedAt: string;
  httpsListenerBound: boolean;
  upstreamTlsTerminated: boolean;
  httpsEnabled: boolean;
  acmeDirectoryUrl: string;
  challenges: TlsChallengeCapability[];
}

export interface ExpiryCheckSummary {
  checked: number;
  expiring: string[];
  expired: string[];
  renewed: string[];
  renewalFailed: Array<{ domainId: string; hostname: string; error: string }>;
}

export interface IssueAcmeOptions {
  email: string;
  directoryUrl?: string;
  dnsProvider: Dns01Credentials;
  /** Optional override to test ACME flow against local mock server. */
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
}

export interface CertificateManagerOptions {
  homeDir: string;
  dbContext: import('@meowdeploy/database').DatabaseContext;
  keyManager: import('@meowdeploy/security').KeyManager;
  eventBus?: import('@meowdeploy/shared').TypedEventBus<import('@meowdeploy/shared').PlatformEventMap>;
  logger?: import('@meowdeploy/logging').Logger;
  defaultDirectoryUrl?: string;
  expiryWarningDays?: number;
  renewalCheckIntervalMs?: number;
  upstreamTlsTerminated?: boolean;
  isTlsListenerBound?: () => boolean;
  onCertificatesChanged?: (
    bundles: import('@meowdeploy/ingress-manager').TlsCertificateBundle[],
  ) => void | Promise<void>;
  /** Optional overrides strictly for unit/integration testing. */
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  now?: () => Date;
}
