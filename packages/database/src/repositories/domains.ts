import type { DatabaseSync } from 'node:sqlite';
import { generateId } from '@meowdeploy/security';
import { ConflictError, NotFoundError, type EnvEnvironment } from '@meowdeploy/shared';
import { withTransaction } from '../connection.js';

export interface DomainRecord {
  id: string;
  applicationId: string;
  hostname: string;
  environment: EnvEnvironment;
  isPrimary: boolean;
  isWildcard: boolean;
  verificationToken: string | null;
  dnsStatus: 'pending' | 'verified' | 'failed';
  routingStatus: 'pending' | 'active' | 'inactive' | 'error';
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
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

interface RawDomainRow {
  id: string;
  application_id: string;
  hostname: string;
  environment: EnvEnvironment;
  is_primary: number;
  is_wildcard: number;
  verification_token: string | null;
  dns_status: 'pending' | 'verified' | 'failed';
  routing_status: 'pending' | 'active' | 'inactive' | 'error';
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

function toDomain(row: RawDomainRow): DomainRecord {
  return {
    id: row.id,
    applicationId: row.application_id,
    hostname: row.hostname,
    environment: row.environment,
    isPrimary: row.is_primary === 1,
    isWildcard: row.is_wildcard === 1,
    verificationToken: row.verification_token,
    dnsStatus: row.dns_status,
    routingStatus: row.routing_status,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DomainsRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(input: {
    applicationId: string;
    hostname: string;
    environment?: EnvEnvironment;
    isPrimary?: boolean;
    isWildcard?: boolean;
    verificationToken?: string | null;
  }): DomainRecord {
    const id = generateId('dom');
    const hostname = input.hostname.trim().toLowerCase();
    const now = new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO domains (
             id, application_id, hostname, environment, is_primary, is_wildcard,
             verification_token, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.applicationId,
          hostname,
          input.environment ?? 'production',
          input.isPrimary ? 1 : 0,
          input.isWildcard ? 1 : 0,
          input.verificationToken ?? null,
          now,
          now,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new ConflictError(`Domain '${hostname}' is already attached to an application.`);
      }
      throw err;
    }

    return this.findById(id)!;
  }

  public findById(id: string): DomainRecord | null {
    const row = this.db.prepare('SELECT * FROM domains WHERE id = ?').get(id) as
      | RawDomainRow
      | undefined;
    return row ? toDomain(row) : null;
  }

  public findByHostname(hostname: string): DomainRecord | null {
    const row = this.db
      .prepare('SELECT * FROM domains WHERE hostname = ? COLLATE NOCASE')
      .get(hostname.trim().toLowerCase()) as RawDomainRow | undefined;
    return row ? toDomain(row) : null;
  }

  public findByHostnameOrWildcard(hostname: string): DomainRecord | null {
    const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
    const exact = this.findByHostname(normalized);
    if (exact) return exact;

    const labels = normalized.split('.');
    for (let i = 1; i <= labels.length - 2; i += 1) {
      const wildcard = `*.${labels.slice(i).join('.')}`;
      const match = this.findByHostname(wildcard);
      if (match && match.isWildcard) return match;
    }
    return null;
  }

  public listByApplication(applicationId: string): DomainRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM domains WHERE application_id = ? ORDER BY is_primary DESC, hostname ASC')
      .all(applicationId) as unknown as RawDomainRow[];
    return rows.map(toDomain);
  }

  public listByApplicationAndEnvironment(
    applicationId: string,
    environment: EnvEnvironment,
  ): DomainRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM domains WHERE application_id = ? AND environment = ? ORDER BY is_primary DESC, hostname ASC',
      )
      .all(applicationId, environment) as unknown as RawDomainRow[];
    return rows.map(toDomain);
  }

  public listAll(): DomainRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM domains ORDER BY hostname ASC')
      .all() as unknown as RawDomainRow[];
    return rows.map(toDomain);
  }

  public updateStatus(
    id: string,
    patch: {
      dnsStatus?: DomainRecord['dnsStatus'];
      routingStatus?: DomainRecord['routingStatus'];
      lastCheckedAt?: string;
    },
  ): DomainRecord {
    const existing = this.findById(id);
    if (!existing) throw new NotFoundError('Domain', id);
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE domains
         SET dns_status = ?, routing_status = ?, last_checked_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.dnsStatus ?? existing.dnsStatus,
        patch.routingStatus ?? existing.routingStatus,
        patch.lastCheckedAt ?? now,
        now,
        id,
      );

    return this.findById(id)!;
  }

  public setPrimary(id: string): DomainRecord {
    return withTransaction(this.db, () => {
      const existing = this.findById(id);
      if (!existing) throw new NotFoundError('Domain', id);
      const now = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE domains SET is_primary = 0, updated_at = ?
           WHERE application_id = ? AND environment = ? AND is_primary = 1`,
        )
        .run(now, existing.applicationId, existing.environment);

      this.db
        .prepare('UPDATE domains SET is_primary = 1, updated_at = ? WHERE id = ?')
        .run(now, id);

      return this.findById(id)!;
    });
  }

  public delete(id: string): void {
    const res = this.db.prepare('DELETE FROM domains WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Domain', id);
  }

  public upsertCertificate(input: {
    domainId: string;
    hostname: string;
    provider: CertificateRecord['provider'];
    dnsCredentialsEnc?: string | null;
    certPath?: string | null;
    keyPath?: string | null;
    issuer?: string | null;
    status: CertificateRecord['status'];
    issuedAt?: string | null;
    expiresAt?: string | null;
    lastError?: string | null;
  }): CertificateRecord {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT id FROM certificates WHERE domain_id = ? LIMIT 1')
      .get(input.domainId) as { id: string } | undefined;

    const id = existing?.id ?? generateId('crt');
    if (existing) {
      this.db
        .prepare(
          `UPDATE certificates
           SET hostname = ?, provider = ?, dns_credentials_enc = COALESCE(?, dns_credentials_enc),
               cert_path = ?, key_path = ?, issuer = ?, status = ?,
               issued_at = ?, expires_at = ?, last_error = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.hostname.toLowerCase(),
          input.provider,
          input.dnsCredentialsEnc ?? null,
          input.certPath ?? null,
          input.keyPath ?? null,
          input.issuer ?? null,
          input.status,
          input.issuedAt ?? null,
          input.expiresAt ?? null,
          input.lastError ?? null,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO certificates (
             id, domain_id, hostname, provider, dns_credentials_enc, cert_path, key_path,
             issuer, status, issued_at, expires_at, last_error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.domainId,
          input.hostname.toLowerCase(),
          input.provider,
          input.dnsCredentialsEnc ?? null,
          input.certPath ?? null,
          input.keyPath ?? null,
          input.issuer ?? null,
          input.status,
          input.issuedAt ?? null,
          input.expiresAt ?? null,
          input.lastError ?? null,
          now,
          now,
        );
    }

    const row = this.db
      .prepare(
        `SELECT id, domain_id, hostname, provider, cert_path, key_path, issuer, status,
                issued_at, expires_at, last_error, created_at, updated_at
         FROM certificates WHERE id = ?`,
      )
      .get(id) as {
      id: string;
      domain_id: string;
      hostname: string;
      provider: CertificateRecord['provider'];
      cert_path: string | null;
      key_path: string | null;
      issuer: string | null;
      status: CertificateRecord['status'];
      issued_at: string | null;
      expires_at: string | null;
      last_error: string | null;
      created_at: string;
      updated_at: string;
    };

    return {
      id: row.id,
      domainId: row.domain_id,
      hostname: row.hostname,
      provider: row.provider,
      certPath: row.cert_path,
      keyPath: row.key_path,
      issuer: row.issuer,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public listExpiringCertificates(beforeIso: string): CertificateRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, domain_id, hostname, provider, cert_path, key_path, issuer, status,
                issued_at, expires_at, last_error, created_at, updated_at
         FROM certificates
         WHERE expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY expires_at ASC`,
      )
      .all(beforeIso) as Array<{
      id: string;
      domain_id: string;
      hostname: string;
      provider: CertificateRecord['provider'];
      cert_path: string | null;
      key_path: string | null;
      issuer: string | null;
      status: CertificateRecord['status'];
      issued_at: string | null;
      expires_at: string | null;
      last_error: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      domainId: row.domain_id,
      hostname: row.hostname,
      provider: row.provider,
      certPath: row.cert_path,
      keyPath: row.key_path,
      issuer: row.issuer,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public findCertificateById(id: string): CertificateRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, domain_id, hostname, provider, cert_path, key_path, issuer, status,
                issued_at, expires_at, last_error, created_at, updated_at
         FROM certificates WHERE id = ? LIMIT 1`,
      )
      .get(id) as
      | {
          id: string;
          domain_id: string;
          hostname: string;
          provider: CertificateRecord['provider'];
          cert_path: string | null;
          key_path: string | null;
          issuer: string | null;
          status: CertificateRecord['status'];
          issued_at: string | null;
          expires_at: string | null;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      domainId: row.domain_id,
      hostname: row.hostname,
      provider: row.provider,
      certPath: row.cert_path,
      keyPath: row.key_path,
      issuer: row.issuer,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public findCertificateByDomainId(domainId: string): CertificateRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, domain_id, hostname, provider, cert_path, key_path, issuer, status,
                issued_at, expires_at, last_error, created_at, updated_at
         FROM certificates WHERE domain_id = ? LIMIT 1`,
      )
      .get(domainId) as
      | {
          id: string;
          domain_id: string;
          hostname: string;
          provider: CertificateRecord['provider'];
          cert_path: string | null;
          key_path: string | null;
          issuer: string | null;
          status: CertificateRecord['status'];
          issued_at: string | null;
          expires_at: string | null;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      domainId: row.domain_id,
      hostname: row.hostname,
      provider: row.provider,
      certPath: row.cert_path,
      keyPath: row.key_path,
      issuer: row.issuer,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public listAllCertificates(): CertificateRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, domain_id, hostname, provider, cert_path, key_path, issuer, status,
                issued_at, expires_at, last_error, created_at, updated_at
         FROM certificates ORDER BY hostname ASC`,
      )
      .all() as Array<{
      id: string;
      domain_id: string;
      hostname: string;
      provider: CertificateRecord['provider'];
      cert_path: string | null;
      key_path: string | null;
      issuer: string | null;
      status: CertificateRecord['status'];
      issued_at: string | null;
      expires_at: string | null;
      last_error: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      domainId: row.domain_id,
      hostname: row.hostname,
      provider: row.provider,
      certPath: row.cert_path,
      keyPath: row.key_path,
      issuer: row.issuer,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public getEncryptedDnsCredentials(domainId: string): string | null {
    const row = this.db
      .prepare('SELECT dns_credentials_enc FROM certificates WHERE domain_id = ? LIMIT 1')
      .get(domainId) as { dns_credentials_enc: string | null } | undefined;
    return row?.dns_credentials_enc ?? null;
  }

  public clearDnsCredentials(domainId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE certificates SET dns_credentials_enc = NULL, updated_at = ? WHERE domain_id = ?')
      .run(now, domainId);
  }

  public deleteCertificate(id: string): void {
    const res = this.db.prepare('DELETE FROM certificates WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError('Certificate', id);
  }

  public deleteCertificateByDomainId(domainId: string): number {
    const res = this.db.prepare('DELETE FROM certificates WHERE domain_id = ?').run(domainId);
    return Number(res.changes);
  }
}
