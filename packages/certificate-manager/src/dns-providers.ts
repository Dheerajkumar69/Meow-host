import { safeFetch, type DnsResolverFn } from '@meowdeploy/security';
import { CertificateError } from '@meowdeploy/shared';
import type { Dns01Credentials } from './types.js';

export interface Dns01ChallengeProvider {
  createTxtRecord(recordName: string, value: string): Promise<{ recordId: string }>;
  deleteTxtRecord(recordName: string, recordId: string): Promise<void>;
}

export function getAcmeChallengeRecordName(hostname: string): string {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  const base = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
  return `_acme-challenge.${base}`;
}

export function createDns01Provider(
  credentials: Dns01Credentials,
  options: { fetchImpl?: typeof fetch; dnsResolver?: DnsResolverFn } = {},
): Dns01ChallengeProvider | null {
  if (credentials.providerType === 'manual') {
    return null;
  }

  if (credentials.providerType === 'cloudflare') {
    const { apiToken, zoneId } = credentials;
    if (!apiToken || !zoneId || !/^[a-zA-Z0-9_-]{8,128}$/.test(zoneId)) {
      throw new CertificateError('Invalid Cloudflare DNS-01 credentials (apiToken and zoneId required).');
    }
    const baseUrl = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`;

    return {
      async createTxtRecord(recordName: string, value: string) {
        const res = await safeFetch(baseUrl, {
          method: 'POST',
          allowedProtocols: ['https:'],
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'TXT',
            name: recordName,
            content: value,
            ttl: 120,
          }),
          maxResponseBytes: 256 * 1024,
          timeoutMs: 15_000,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
        });
        if (res.status < 200 || res.status >= 300) {
          throw new CertificateError(
            `Cloudflare DNS-01 TXT creation failed (HTTP ${res.status}).`,
            { statusCode: 502 },
          );
        }
        const parsed = JSON.parse(res.body.toString('utf8')) as {
          success?: boolean;
          result?: { id?: string };
        };
        if (!parsed.success || !parsed.result?.id) {
          throw new CertificateError('Cloudflare DNS-01 API reported failure creating TXT record.', {
            statusCode: 502,
          });
        }
        return { recordId: parsed.result.id };
      },

      async deleteTxtRecord(_recordName: string, recordId: string) {
        await safeFetch(`${baseUrl}/${encodeURIComponent(recordId)}`, {
          method: 'DELETE',
          allowedProtocols: ['https:'],
          headers: {
            Authorization: `Bearer ${apiToken}`,
          },
          maxResponseBytes: 256 * 1024,
          timeoutMs: 15_000,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
        }).catch(() => {
          // Best-effort cleanup; never fail cert issuance on TXT delete.
        });
      },
    };
  }

  // Webhook DNS-01 provider (SSRF-guarded)
  const { createUrl, deleteUrl, authToken } = credentials;
  return {
    async createTxtRecord(recordName: string, value: string) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const res = await safeFetch(createUrl, {
        method: 'POST',
        allowedProtocols: ['https:'],
        headers,
        body: JSON.stringify({ action: 'present', recordName, value }),
        maxResponseBytes: 256 * 1024,
        timeoutMs: 15_000,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
      });
      if (res.status < 200 || res.status >= 300) {
        throw new CertificateError(
          `Webhook DNS-01 TXT creation failed (HTTP ${res.status}).`,
          { statusCode: 502 },
        );
      }
      let recordId = recordName;
      try {
        const parsed = JSON.parse(res.body.toString('utf8')) as { recordId?: string };
        if (typeof parsed.recordId === 'string' && parsed.recordId) {
          recordId = parsed.recordId;
        }
      } catch {
        // Empty/non-JSON 200 is allowed.
      }
      return { recordId };
    },

    async deleteTxtRecord(recordName: string, recordId: string) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      await safeFetch(deleteUrl, {
        method: 'POST',
        allowedProtocols: ['https:'],
        headers,
        body: JSON.stringify({ action: 'cleanup', recordName, recordId }),
        maxResponseBytes: 256 * 1024,
        timeoutMs: 15_000,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
      }).catch(() => {});
    },
  };
}
