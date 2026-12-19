import crypto from 'node:crypto';
import type { CertificateRecord, DatabaseContext } from '@meowdeploy/database';
import type { TlsCertificateBundle } from '@meowdeploy/ingress-manager';
import type { Logger } from '@meowdeploy/logging';
import {
  decryptSecret,
  encryptSecret,
  type DnsResolverFn,
  type KeyManager,
} from '@meowdeploy/security';
import {
  CertificateError,
  NotFoundError,
  type PlatformEventMap,
  type TypedEventBus,
} from '@meowdeploy/shared';
import {
  AcmeClient,
  computeDns01TxtValue,
  LETS_ENCRYPT_PRODUCTION_DIRECTORY,
} from './acme-client.js';
import {
  createDns01Provider,
  getAcmeChallengeRecordName,
} from './dns-providers.js';
import { CertificateStorage } from './storage.js';
import type {
  CertificateManagerOptions,
  Dns01Credentials,
  ExpiryCheckSummary,
  IssueAcmeOptions,
  PendingAcmeOrder,
  TlsCapabilityReport,
} from './types.js';
import { buildCsrDer, generateEcdsaKeyPair, validateCertificateBundle } from './x509.js';

interface StoredAcmeAccount {
  privateKeyPem: string;
  accountUrl: string;
  email: string;
}

interface StoredDnsCredentialsEnvelope {
  email: string;
  directoryUrl: string;
  dnsProvider: Dns01Credentials;
}

const DEFAULT_EXPIRY_WARNING_DAYS = 30;
const DEFAULT_RENEWAL_INTERVAL_MS = 6 * 60 * 60 * 1000;

export class CertificateManager {
  private readonly dbContext: DatabaseContext;
  private readonly keyManager: KeyManager;
  private readonly eventBus: TypedEventBus<PlatformEventMap> | undefined;
  private readonly logger: Logger | undefined;
  private readonly storage: CertificateStorage;
  private readonly defaultDirectoryUrl: string;
  private readonly expiryWarningDays: number;
  private readonly renewalCheckIntervalMs: number;
  private readonly upstreamTlsTerminated: boolean;
  private readonly isTlsListenerBound: () => boolean;
  private readonly onCertificatesChanged:
    | ((bundles: TlsCertificateBundle[]) => void | Promise<void>)
    | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly dnsResolver: CertificateManagerOptions['dnsResolver'];
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly now: () => Date;

  private schedulerTimer: NodeJS.Timeout | null = null;

  constructor(options: CertificateManagerOptions) {
    this.dbContext = options.dbContext;
    this.keyManager = options.keyManager;
    this.eventBus = options.eventBus;
    this.logger = options.logger?.child('certificates');
    this.storage = new CertificateStorage(options.homeDir);
    this.defaultDirectoryUrl = options.defaultDirectoryUrl ?? LETS_ENCRYPT_PRODUCTION_DIRECTORY;
    this.expiryWarningDays = options.expiryWarningDays ?? DEFAULT_EXPIRY_WARNING_DAYS;
    this.renewalCheckIntervalMs = options.renewalCheckIntervalMs ?? DEFAULT_RENEWAL_INTERVAL_MS;
    this.upstreamTlsTerminated = options.upstreamTlsTerminated ?? false;
    this.isTlsListenerBound = options.isTlsListenerBound ?? (() => false);
    this.onCertificatesChanged = options.onCertificatesChanged;
    this.fetchImpl = options.fetchImpl;
    this.dnsResolver = options.dnsResolver;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.maxPollAttempts = options.maxPollAttempts ?? 30;
    this.now = options.now ?? (() => new Date());
  }

  public getTlsCapabilities(): TlsCapabilityReport {
    const httpsListenerBound = this.isTlsListenerBound();
    const httpsEnabled = httpsListenerBound || this.upstreamTlsTerminated;

    return {
      checkedAt: this.now().toISOString(),
      httpsListenerBound,
      upstreamTlsTerminated: this.upstreamTlsTerminated,
      httpsEnabled,
      acmeDirectoryUrl: this.defaultDirectoryUrl,
      challenges: [
        {
          challenge: 'dns-01',
          status: 'AVAILABLE_WITH_CONFIGURATION',
          details:
            'Supported in user-space without root using encrypted Cloudflare API tokens, SSRF-safe DNS webhook providers, or two-step manual TXT records. Supports wildcard certificates.',
        },
        {
          challenge: 'upstream_tls',
          status: this.upstreamTlsTerminated ? 'AVAILABLE' : 'AVAILABLE_WITH_CONFIGURATION',
          details: this.upstreamTlsTerminated
            ? 'Upstream reverse proxy TLS termination is configured as active.'
            : 'Recommended when Caddy, Nginx, or Traefik terminates TLS on ports 80/443 and forwards to MeowDeploy user-space ingress.',
        },
        {
          challenge: 'http-01',
          status: 'BLOCKED_BY_ADMIN_PERMISSIONS',
          details:
            'ACME HTTP-01 requires public TCP port 80 routed to the challenge responder, which is unavailable to an unprivileged process.',
          adminInstructions:
            'Use DNS-01 or delegate TLS termination to an upstream reverse proxy (Caddy/Nginx/Traefik) with access to port 80/443.',
        },
        {
          challenge: 'tls-alpn-01',
          status: 'BLOCKED_BY_ADMIN_PERMISSIONS',
          details:
            'ACME TLS-ALPN-01 requires public TCP port 443 routed directly to the responder, which is unavailable to an unprivileged process.',
          adminInstructions:
            'Use DNS-01 or delegate TLS termination to an upstream reverse proxy.',
        },
      ],
    };
  }

  public startScheduler(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => {
      void this.checkExpiriesAndRenew().catch((err) => {
        this.logger?.error('cert.scheduler_error', {
          message: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.renewalCheckIntervalMs);
    this.schedulerTimer.unref();
  }

  public stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  public configureUpstreamTls(domainId: string, issuer = 'upstream-proxy'): CertificateRecord {
    const domain = this.dbContext.repos.domains.findById(domainId);
    if (!domain) throw new NotFoundError('Domain', domainId);

    const record = this.dbContext.repos.domains.upsertCertificate({
      domainId: domain.id,
      hostname: domain.hostname,
      provider: 'upstream',
      certPath: null,
      keyPath: null,
      issuer,
      status: 'active',
      issuedAt: null,
      expiresAt: null,
      lastError: null,
    });
    this.dbContext.repos.domains.clearDnsCredentials(domain.id);
    this.emitStatusChanged(record);
    return record;
  }

  public async installManualCertificate(
    domainId: string,
    certPem: string,
    keyPem: string,
  ): Promise<CertificateRecord> {
    const domain = this.dbContext.repos.domains.findById(domainId);
    if (!domain) throw new NotFoundError('Domain', domainId);

    const validation = validateCertificateBundle(certPem, keyPem, domain.hostname, {
      now: this.now(),
      expiryWarningDays: this.expiryWarningDays,
    });
    if (!validation.valid) {
      throw new CertificateError(
        `Certificate validation failed: ${validation.errors.join(' ')}`,
        { details: { errors: validation.errors } },
      );
    }

    const storedPaths = this.storage.writeAtomic(domain.id, certPem, keyPem);
    const status: CertificateRecord['status'] = validation.expiringSoon ? 'expiring' : 'active';

    const record = this.dbContext.repos.domains.upsertCertificate({
      domainId: domain.id,
      hostname: domain.hostname,
      provider: 'manual',
      certPath: storedPaths.certPath,
      keyPath: storedPaths.keyPath,
      issuer: validation.issuer,
      status,
      issuedAt: validation.issuedAt,
      expiresAt: validation.expiresAt,
      lastError: null,
    });
    this.dbContext.repos.domains.clearDnsCredentials(domain.id);
    this.clearPendingOrder(domain.id);

    await this.notifyCertificatesChanged();
    this.emitStatusChanged(record);
    return record;
  }

  public async requestAcmeDns01Certificate(
    domainId: string,
    options: IssueAcmeOptions,
  ): Promise<
    | { mode: 'issued'; certificate: CertificateRecord }
    | { mode: 'pending_manual_dns'; certificate: CertificateRecord; pending: Omit<PendingAcmeOrder, 'privateKeyPemEnc'> }
  > {
    const domain = this.dbContext.repos.domains.findById(domainId);
    if (!domain) throw new NotFoundError('Domain', domainId);

    const directoryUrl = options.directoryUrl ?? this.defaultDirectoryUrl;
    const fetchImpl = options.fetchImpl ?? this.fetchImpl;
    const dnsResolver = options.dnsResolver ?? this.dnsResolver;

    const existingCert = this.dbContext.repos.domains.findCertificateByDomainId(domain.id);
    const certKeyPair = generateEcdsaKeyPair();

    // Encrypt DNS provider config + email + directoryUrl bound with domain-specific AAD.
    const credEnvelope: StoredDnsCredentialsEnvelope = {
      email: options.email,
      directoryUrl,
      dnsProvider: options.dnsProvider,
    };
    const dnsCredentialsEnc = encryptSecret(
      JSON.stringify(credEnvelope),
      this.keyManager,
      this.credAad(domain.id, domain.hostname),
    );

    const recordFailure = (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const record = this.dbContext.repos.domains.upsertCertificate({
        domainId: domain.id,
        hostname: domain.hostname,
        provider: 'acme_dns01',
        dnsCredentialsEnc,
        certPath: existingCert?.certPath ?? null,
        keyPath: existingCert?.keyPath ?? null,
        issuer: existingCert?.issuer ?? null,
        status: existingCert?.certPath ? existingCert.status : 'failed',
        issuedAt: existingCert?.issuedAt ?? null,
        expiresAt: existingCert?.expiresAt ?? null,
        lastError: message,
      });
      this.emitStatusChanged(record, message);
    };

    let acmeAccount: StoredAcmeAccount;
    let client: AcmeClient;
    let orderUrl: string;
    let order: import('./acme-client.js').AcmeOrderResponse;
    let authzUrl: string;
    let dnsChallenge: { type: string; url: string; status: string; token: string };

    try {
      acmeAccount = await this.getOrCreateAcmeAccount(directoryUrl, options.email, {
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsResolver ? { dnsResolver } : {}),
      });

      client = new AcmeClient({
        directoryUrl,
        accountPrivateKeyPem: acmeAccount.privateKeyPem,
        accountUrl: acmeAccount.accountUrl,
        pollIntervalMs: this.pollIntervalMs,
        maxPollAttempts: this.maxPollAttempts,
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsResolver ? { dnsResolver } : {}),
      });

      const createdOrder = await client.createOrder(domain.hostname);
      orderUrl = createdOrder.orderUrl;
      order = createdOrder.order;
      const firstAuthzUrl = order.authorizations[0];
      if (!firstAuthzUrl) {
        throw new CertificateError('ACME order returned no authorizations.', { statusCode: 502 });
      }
      authzUrl = firstAuthzUrl;
      const authz = await client.fetchAuthorization(authzUrl);
      const chall = authz.challenges.find((c) => c.type === 'dns-01');
      if (!chall) {
        throw new CertificateError('ACME server did not offer a dns-01 challenge for this domain.', {
          statusCode: 502,
        });
      }
      dnsChallenge = chall;
    } catch (err) {
      recordFailure(err);
      throw err;
    }

    const txtRecordName = getAcmeChallengeRecordName(domain.hostname);
    const txtRecordValue = computeDns01TxtValue(dnsChallenge.token, acmeAccount.privateKeyPem);

    const provider = createDns01Provider(options.dnsProvider, {
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(dnsResolver ? { dnsResolver } : {}),
    });

    // Two-step manual DNS-01 mode: persist encrypted order state and return TXT instruction.
    if (!provider) {
      const pending: PendingAcmeOrder = {
        domainId: domain.id,
        hostname: domain.hostname,
        directoryUrl,
        orderUrl,
        finalizeUrl: order.finalize,
        authorizationUrl: authzUrl,
        challengeUrl: dnsChallenge.url,
        challengeToken: dnsChallenge.token,
        txtRecordName,
        txtRecordValue,
        privateKeyPemEnc: encryptSecret(
          certKeyPair.privateKeyPem,
          this.keyManager,
          this.orderAad(domain.id),
        ),
        createdAt: this.now().toISOString(),
      };
      this.savePendingOrder(domain.id, pending);

      const certRecord = this.dbContext.repos.domains.upsertCertificate({
        domainId: domain.id,
        hostname: domain.hostname,
        provider: 'acme_dns01',
        dnsCredentialsEnc,
        certPath: null,
        keyPath: null,
        issuer: null,
        status: 'pending',
        issuedAt: null,
        expiresAt: null,
        lastError: null,
      });
      this.emitStatusChanged(certRecord);

      const { privateKeyPemEnc: _omit, ...publicPending } = pending;
      return { mode: 'pending_manual_dns', certificate: certRecord, pending: publicPending };
    }

    // Automated DNS-01 flow (Cloudflare or Webhook).
    let createdRecordId: string | null = null;
    try {
      const created = await provider.createTxtRecord(txtRecordName, txtRecordValue);
      createdRecordId = created.recordId;

      await client.triggerChallenge(dnsChallenge.url);
      await client.pollAuthorizationValid(authzUrl);

      const csrDer = buildCsrDer([domain.hostname], certKeyPair.privateKeyPem);
      const certPem = await client.finalizeAndDownloadCert(orderUrl, order.finalize, csrDer);

      const validation = validateCertificateBundle(certPem, certKeyPair.privateKeyPem, domain.hostname, {
        now: this.now(),
        expiryWarningDays: this.expiryWarningDays,
      });
      if (!validation.valid) {
        throw new CertificateError(
          `Issued certificate failed validation: ${validation.errors.join(' ')}`,
          { statusCode: 502 },
        );
      }

      const storedPaths = this.storage.writeAtomic(domain.id, certPem, certKeyPair.privateKeyPem);
      const status: CertificateRecord['status'] = validation.expiringSoon ? 'expiring' : 'active';
      const certRecord = this.dbContext.repos.domains.upsertCertificate({
        domainId: domain.id,
        hostname: domain.hostname,
        provider: 'acme_dns01',
        dnsCredentialsEnc,
        certPath: storedPaths.certPath,
        keyPath: storedPaths.keyPath,
        issuer: validation.issuer,
        status,
        issuedAt: validation.issuedAt,
        expiresAt: validation.expiresAt,
        lastError: null,
      });
      this.clearPendingOrder(domain.id);

      await this.notifyCertificatesChanged();
      this.emitStatusChanged(certRecord);
      return { mode: 'issued', certificate: certRecord };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Preserve any existing valid cert files on disk during failed renewal.
      const existingCert = this.dbContext.repos.domains.findCertificateByDomainId(domain.id);
      const record = this.dbContext.repos.domains.upsertCertificate({
        domainId: domain.id,
        hostname: domain.hostname,
        provider: 'acme_dns01',
        dnsCredentialsEnc,
        certPath: existingCert?.certPath ?? null,
        keyPath: existingCert?.keyPath ?? null,
        issuer: existingCert?.issuer ?? null,
        status: existingCert?.certPath ? existingCert.status : 'failed',
        issuedAt: existingCert?.issuedAt ?? null,
        expiresAt: existingCert?.expiresAt ?? null,
        lastError: message,
      });
      this.emitStatusChanged(record, message);
      throw err;
    } finally {
      if (createdRecordId) {
        await provider.deleteTxtRecord(txtRecordName, createdRecordId);
      }
    }
  }

  public async finalizePendingChallenge(domainId: string): Promise<CertificateRecord> {
    const domain = this.dbContext.repos.domains.findById(domainId);
    if (!domain) throw new NotFoundError('Domain', domainId);

    const pending = this.loadPendingOrder(domainId);
    if (!pending) {
      throw new CertificateError(`No pending manual DNS-01 challenge found for domain '${domain.hostname}'.`);
    }

    const credEnc = this.dbContext.repos.domains.getEncryptedDnsCredentials(domain.id);
    if (!credEnc) {
      throw new CertificateError('Missing encrypted ACME metadata for pending challenge.');
    }
    const creds = JSON.parse(
      decryptSecret(credEnc, this.keyManager, this.credAad(domain.id, domain.hostname)),
    ) as StoredDnsCredentialsEnvelope;

    const acmeAccount = this.loadAcmeAccount(pending.directoryUrl);
    if (!acmeAccount) {
      throw new CertificateError('ACME account key for pending order could not be loaded.');
    }

    const client = new AcmeClient({
      directoryUrl: pending.directoryUrl,
      accountPrivateKeyPem: acmeAccount.privateKeyPem,
      accountUrl: acmeAccount.accountUrl,
      pollIntervalMs: this.pollIntervalMs,
      maxPollAttempts: this.maxPollAttempts,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(this.dnsResolver ? { dnsResolver: this.dnsResolver } : {}),
    });

    const certKeyPem = decryptSecret(
      pending.privateKeyPemEnc,
      this.keyManager,
      this.orderAad(domain.id),
    );

    try {
      await client.triggerChallenge(pending.challengeUrl);
      await client.pollAuthorizationValid(pending.authorizationUrl);

      const csrDer = buildCsrDer([domain.hostname], certKeyPem);
      const certPem = await client.finalizeAndDownloadCert(
        pending.orderUrl,
        pending.finalizeUrl,
        csrDer,
      );

      const validation = validateCertificateBundle(certPem, certKeyPem, domain.hostname, {
        now: this.now(),
        expiryWarningDays: this.expiryWarningDays,
      });
      if (!validation.valid) {
        throw new CertificateError(
          `Issued certificate failed validation: ${validation.errors.join(' ')}`,
          { statusCode: 502 },
        );
      }

      const storedPaths = this.storage.writeAtomic(domain.id, certPem, certKeyPem);
      const status: CertificateRecord['status'] = validation.expiringSoon ? 'expiring' : 'active';
      const certRecord = this.dbContext.repos.domains.upsertCertificate({
        domainId: domain.id,
        hostname: domain.hostname,
        provider: 'acme_dns01',
        dnsCredentialsEnc: credEnc,
        certPath: storedPaths.certPath,
        keyPath: storedPaths.keyPath,
        issuer: validation.issuer,
        status,
        issuedAt: validation.issuedAt,
        expiresAt: validation.expiresAt,
        lastError: null,
      });
      this.clearPendingOrder(domain.id);
      await this.notifyCertificatesChanged();
      this.emitStatusChanged(certRecord);
      return certRecord;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const existingCert = this.dbContext.repos.domains.findCertificateByDomainId(domain.id);
      const record = this.dbContext.repos.domains.upsertCertificate({
        domainId: domain.id,
        hostname: domain.hostname,
        provider: 'acme_dns01',
        dnsCredentialsEnc: credEnc,
        certPath: existingCert?.certPath ?? null,
        keyPath: existingCert?.keyPath ?? null,
        issuer: existingCert?.issuer ?? null,
        status: existingCert?.certPath ? existingCert.status : 'failed',
        issuedAt: existingCert?.issuedAt ?? null,
        expiresAt: existingCert?.expiresAt ?? null,
        lastError: message,
      });
      this.emitStatusChanged(record, message);
      throw err;
    } finally {
      // Clear reference to creds email if unused.
      void creds;
    }
  }

  public async renewCertificate(domainId: string): Promise<CertificateRecord> {
    const domain = this.dbContext.repos.domains.findById(domainId);
    if (!domain) throw new NotFoundError('Domain', domainId);

    const existing = this.dbContext.repos.domains.findCertificateByDomainId(domainId);
    if (!existing) throw new NotFoundError('Certificate', domainId);

    if (existing.provider !== 'acme_dns01') {
      throw new CertificateError(
        `Certificate with provider '${existing.provider}' does not support automated renewal.`,
      );
    }

    const credEnc = this.dbContext.repos.domains.getEncryptedDnsCredentials(domain.id);
    if (!credEnc) {
      throw new CertificateError('No encrypted DNS-01 provider credentials stored for renewal.');
    }

    const creds = JSON.parse(
      decryptSecret(credEnc, this.keyManager, this.credAad(domain.id, domain.hostname)),
    ) as StoredDnsCredentialsEnvelope;

    if (creds.dnsProvider.providerType === 'manual') {
      throw new CertificateError(
        'Manual DNS-01 certificates require re-running issuance with a new TXT challenge.',
      );
    }

    const res = await this.requestAcmeDns01Certificate(domain.id, {
      email: creds.email,
      directoryUrl: creds.directoryUrl,
      dnsProvider: creds.dnsProvider,
    });
    return res.certificate;
  }

  public async removeCertificate(domainId: string): Promise<void> {
    this.storage.remove(domainId);
    this.clearPendingOrder(domainId);
    this.dbContext.repos.domains.deleteCertificateByDomainId(domainId);
    await this.notifyCertificatesChanged();
  }

  public getPendingChallenge(domainId: string): Omit<PendingAcmeOrder, 'privateKeyPemEnc'> | null {
    const pending = this.loadPendingOrder(domainId);
    if (!pending) return null;
    const { privateKeyPemEnc: _omit, ...pub } = pending;
    return pub;
  }

  public loadActiveTlsBundles(): TlsCertificateBundle[] {
    const certs = this.dbContext.repos.domains.listAllCertificates();
    const bundles: TlsCertificateBundle[] = [];

    for (const cert of certs) {
      if (cert.provider === 'upstream') continue;
      if (cert.status !== 'active' && cert.status !== 'expiring') continue;
      const disk = this.storage.read(cert.domainId);
      if (!disk) continue;
      try {
        const check = validateCertificateBundle(disk.certPem, disk.keyPem, cert.hostname, {
          now: this.now(),
          expiryWarningDays: this.expiryWarningDays,
        });
        if (check.keyMatches && check.hostnameMatches && !check.expired && !check.notYetValid) {
          bundles.push({
            hostname: cert.hostname,
            isWildcard: cert.hostname.startsWith('*.'),
            certPem: disk.certPem,
            keyPem: disk.keyPem,
          });
        }
      } catch {
        this.logger?.warn('cert.bundle_load_skipped', {
          domainId: cert.domainId,
          hostname: cert.hostname,
        });
      }
    }

    return bundles;
  }

  public async checkExpiriesAndRenew(options: { autoRenew?: boolean } = {}): Promise<ExpiryCheckSummary> {
    const autoRenew = options.autoRenew ?? true;
    const now = this.now();
    const certs = this.dbContext.repos.domains.listAllCertificates();
    const summary: ExpiryCheckSummary = {
      checked: certs.length,
      expiring: [],
      expired: [],
      renewed: [],
      renewalFailed: [],
    };

    for (const cert of certs) {
      if (cert.provider === 'upstream' || !cert.expiresAt) continue;

      const expiresMs = Date.parse(cert.expiresAt);
      const daysRemaining = Math.floor((expiresMs - now.getTime()) / (24 * 60 * 60 * 1000));
      const isExpired = expiresMs <= now.getTime();
      const isExpiring = !isExpired && daysRemaining <= this.expiryWarningDays;

      if (isExpired) {
        summary.expired.push(cert.hostname);
        if (cert.status !== 'expired') {
          const updated = this.dbContext.repos.domains.upsertCertificate({
            domainId: cert.domainId,
            hostname: cert.hostname,
            provider: cert.provider,
            certPath: cert.certPath,
            keyPath: cert.keyPath,
            issuer: cert.issuer,
            status: 'expired',
            issuedAt: cert.issuedAt,
            expiresAt: cert.expiresAt,
            lastError: cert.lastError ?? 'Certificate has expired.',
          });
          this.emitStatusChanged(updated, 'Certificate has expired.');
        }
      } else if (isExpiring) {
        summary.expiring.push(cert.hostname);
        if (cert.status !== 'expiring') {
          const updated = this.dbContext.repos.domains.upsertCertificate({
            domainId: cert.domainId,
            hostname: cert.hostname,
            provider: cert.provider,
            certPath: cert.certPath,
            keyPath: cert.keyPath,
            issuer: cert.issuer,
            status: 'expiring',
            issuedAt: cert.issuedAt,
            expiresAt: cert.expiresAt,
            lastError: cert.lastError,
          });
          this.emitStatusChanged(updated);
        }
        this.eventBus?.emit('certificate.expiring', {
          certificateId: cert.id,
          domainId: cert.domainId,
          hostname: cert.hostname,
          expiresAt: cert.expiresAt,
          daysRemaining,
          timestamp: now.toISOString(),
        });
      }

      if (autoRenew && (isExpired || isExpiring) && cert.provider === 'acme_dns01') {
        try {
          await this.renewCertificate(cert.domainId);
          summary.renewed.push(cert.hostname);
        } catch (err) {
          summary.renewalFailed.push({
            domainId: cert.domainId,
            hostname: cert.hostname,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return summary;
  }

  private async notifyCertificatesChanged(): Promise<void> {
    if (!this.onCertificatesChanged) return;
    const bundles = this.loadActiveTlsBundles();
    await this.onCertificatesChanged(bundles);
  }

  private emitStatusChanged(cert: CertificateRecord, error?: string): void {
    this.eventBus?.emit('certificate.status_changed', {
      certificateId: cert.id,
      domainId: cert.domainId,
      hostname: cert.hostname,
      status: cert.status,
      expiresAt: cert.expiresAt,
      ...(error !== undefined ? { error } : {}),
      timestamp: this.now().toISOString(),
    });
  }

  private accountSettingKey(directoryUrl: string): string {
    const hash = crypto.createHash('sha256').update(directoryUrl).digest('hex').slice(0, 16);
    return `acme.account.${hash}`;
  }

  private orderSettingKey(domainId: string): string {
    return `acme.order.${domainId}`;
  }

  private credAad(domainId: string, hostname: string): string {
    return `cert:${domainId}:${hostname.toLowerCase()}`;
  }

  private orderAad(domainId: string): string {
    return `acme-order:${domainId}`;
  }

  private loadAcmeAccount(directoryUrl: string): StoredAcmeAccount | null {
    return this.dbContext.repos.settings.get<StoredAcmeAccount>(this.accountSettingKey(directoryUrl));
  }

  private async getOrCreateAcmeAccount(
    directoryUrl: string,
    email: string,
    opts: { fetchImpl?: typeof fetch; dnsResolver?: DnsResolverFn },
  ): Promise<StoredAcmeAccount> {
    const existing = this.loadAcmeAccount(directoryUrl);
    if (existing) return existing;

    const { privateKeyPem } = generateEcdsaKeyPair();
    const client = new AcmeClient({
      directoryUrl,
      accountPrivateKeyPem: privateKeyPem,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.dnsResolver ? { dnsResolver: opts.dnsResolver } : {}),
    });
    const accountUrl = await client.ensureAccount(email);
    const created: StoredAcmeAccount = { privateKeyPem, accountUrl, email };
    this.dbContext.repos.settings.set(this.accountSettingKey(directoryUrl), created, {
      encrypted: true,
    });
    return created;
  }

  private savePendingOrder(domainId: string, pending: PendingAcmeOrder): void {
    this.dbContext.repos.settings.set(this.orderSettingKey(domainId), pending, {
      encrypted: true,
    });
  }

  private loadPendingOrder(domainId: string): PendingAcmeOrder | null {
    return this.dbContext.repos.settings.get<PendingAcmeOrder>(this.orderSettingKey(domainId));
  }

  private clearPendingOrder(domainId: string): void {
    this.dbContext.repos.settings.delete(this.orderSettingKey(domainId));
  }
}
