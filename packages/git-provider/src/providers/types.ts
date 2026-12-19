import type { DnsResolverFn } from '@meowdeploy/security';
import type { GitProviderName } from '../url-validation.js';

export type ProviderCredential = {
  username?: string | null;
  secret: string;
};

export interface ProviderRequestOptions {
  apiBaseUrl?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  dnsResolver?: DnsResolverFn;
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

export interface TokenVerificationResult {
  valid: boolean;
  provider: GitProviderName;
  username: string | null;
  displayName: string | null;
  scopes: string[];
  warning?: string;
  error?: string;
}

export interface ListRepositoriesInput extends ProviderRequestOptions {
  credential: ProviderCredential;
  search?: string;
  page?: number;
  perPage?: number;
}

export interface ListRepositoriesResult {
  items: RemoteRepositorySummary[];
  page: number;
  perPage: number;
  hasMore: boolean;
}

export interface ListBranchesInput extends ProviderRequestOptions {
  credential: ProviderCredential;
  owner: string;
  name: string;
}

export type CommitStatusState = 'pending' | 'success' | 'failure' | 'error';

export interface CommitStatusInput extends ProviderRequestOptions {
  credential: ProviderCredential;
  owner: string;
  name: string;
  commitSha: string;
  state: CommitStatusState;
  context: string;
  description: string;
  targetUrl?: string | null;
}

export interface CommitStatusResult {
  reported: boolean;
  state: CommitStatusState;
  providerUrl?: string | null;
  error?: string;
}

export interface WebhookRepositoryIdentity {
  owner: string | null;
  name: string | null;
  fullName: string | null;
  externalId?: string | null;
}

export type WebhookSignatureResult =
  | { valid: true }
  | { valid: false; reason: string };

export type WebhookHeaders = Readonly<Record<string, string | string[] | undefined>>;

export type ParsedWebhookEvent =
  | {
      kind: 'ping';
      deliveryId: string;
      eventType: string;
      repository: WebhookRepositoryIdentity;
    }
  | {
      kind: 'push';
      deliveryId: string;
      eventType: string;
      repository: WebhookRepositoryIdentity;
      branch: string;
      commitSha: string;
      commitMessage: string | null;
      authorName: string | null;
      deleted: boolean;
    }
  | {
      kind: 'pull_request';
      deliveryId: string;
      eventType: string;
      repository: WebhookRepositoryIdentity;
      action: 'opened' | 'synchronize' | 'reopened' | 'closed';
      prNumber: number;
      branch: string;
      headSha: string | null;
      title: string | null;
      authorName: string | null;
      htmlUrl: string | null;
      isFork: boolean;
    }
  | {
      kind: 'ignored';
      deliveryId: string;
      eventType: string;
      repository: WebhookRepositoryIdentity | null;
      reason: string;
    };

export interface ProviderScopeRequirement {
  name: string;
  access: 'read' | 'write';
  purpose: string;
}

export interface GitAutomationProviderAdapter {
  readonly provider: Exclude<GitProviderName, 'generic'>;
  getDefaultApiBaseUrl(): string;
  getRequiredScopes(): ProviderScopeRequirement[];
  getWebhookSetupInfo(): {
    signatureHeader: string;
    eventHeader: string;
    deliveryHeader: string;
    recommendedEvents: string[];
    secretFormatNote: string;
  };
  verifyToken(
    credential: ProviderCredential,
    options?: ProviderRequestOptions,
  ): Promise<TokenVerificationResult>;
  listRepositories(input: ListRepositoriesInput): Promise<ListRepositoriesResult>;
  listBranches(input: ListBranchesInput): Promise<RemoteBranchSummary[]>;
  verifyWebhookSignature(
    rawBody: Buffer,
    headers: WebhookHeaders,
    secret: string,
  ): WebhookSignatureResult;
  parseWebhookEvent(rawBody: Buffer, headers: WebhookHeaders): ParsedWebhookEvent;
  reportCommitStatus(input: CommitStatusInput): Promise<CommitStatusResult>;
}
