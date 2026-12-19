import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { getVerificationRecordName, validateAndNormalizeHostname } from './validation.js';

export interface DnsResolver {
  resolveTxt(hostname: string): Promise<string[][]>;
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  resolveCname(hostname: string): Promise<string[]>;
}

export const defaultDnsResolver: DnsResolver = {
  resolveTxt: (hostname) => dns.resolveTxt(hostname),
  resolve4: (hostname) => dns.resolve4(hostname),
  resolve6: (hostname) => dns.resolve6(hostname),
  resolveCname: (hostname) => dns.resolveCname(hostname),
};

export interface DomainDnsVerificationResult {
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

function isNotFoundDnsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN';
}

export async function verifyDomainDns(params: {
  hostname: string;
  verificationToken: string | null;
  expectedServerIps?: readonly string[];
  ingressPort?: number;
  resolver?: DnsResolver;
}): Promise<DomainDnsVerificationResult> {
  const resolver = params.resolver ?? defaultDnsResolver;
  const validated = validateAndNormalizeHostname(params.hostname);
  const verificationRecordName = getVerificationRecordName(validated.hostname);
  const errors: string[] = [];

  // 1. TXT ownership check
  let txtRecordsFound: string[] = [];
  let ownershipVerified = false;
  try {
    const rawTxt = await resolver.resolveTxt(verificationRecordName);
    txtRecordsFound = rawTxt.map((chunks) => chunks.join('').trim());
    if (params.verificationToken) {
      ownershipVerified = txtRecordsFound.some((val) => val === params.verificationToken);
    }
  } catch (err) {
    if (!isNotFoundDnsError(err)) {
      errors.push(`TXT lookup failed for ${verificationRecordName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. A / AAAA / CNAME routing check (random nonce label for wildcards)
  const probeHostname = validated.isWildcard
    ? `md-probe-${crypto.randomBytes(6).toString('hex')}.${validated.baseDomain}`
    : validated.hostname;

  let ipv4Addresses: string[] = [];
  let ipv6Addresses: string[] = [];
  let cnameTargets: string[] = [];

  await Promise.all([
    resolver.resolve4(probeHostname).then(
      (res) => {
        ipv4Addresses = res;
      },
      (err) => {
        if (!isNotFoundDnsError(err)) {
          errors.push(`A lookup failed for ${probeHostname}: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    ),
    resolver.resolve6(probeHostname).then(
      (res) => {
        ipv6Addresses = res;
      },
      (err) => {
        if (!isNotFoundDnsError(err)) {
          errors.push(`AAAA lookup failed for ${probeHostname}: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    ),
    resolver.resolveCname(probeHostname).then(
      (res) => {
        cnameTargets = res;
      },
      (err) => {
        if (!isNotFoundDnsError(err)) {
          errors.push(`CNAME lookup failed for ${probeHostname}: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    ),
  ]);

  const resolvedIps = [...ipv4Addresses, ...ipv6Addresses];
  const resolvesToHost = resolvedIps.length > 0 || cnameTargets.length > 0;

  let matchesExpectedIp: boolean | null = null;
  if (params.expectedServerIps && params.expectedServerIps.length > 0) {
    const expected = new Set(params.expectedServerIps.map((ip) => ip.trim().toLowerCase()));
    matchesExpectedIp = resolvedIps.some((ip) => expected.has(ip.trim().toLowerCase()));
  }

  const verified = params.verificationToken ? ownershipVerified : resolvesToHost;
  const dnsStatus: 'verified' | 'failed' = verified ? 'verified' : 'failed';

  const portHint = params.ingressPort ?? 8080;
  const routingNote =
    `DNS records alone do not route HTTP/HTTPS traffic to MeowDeploy's unprivileged ingress port (:${portHint}). ` +
    `Configure an upstream reverse proxy (Caddy, Nginx, Traefik) or tunnel to forward traffic for '${validated.hostname}' to port ${portHint}.`;

  return {
    hostname: validated.hostname,
    verificationRecordName,
    expectedToken: params.verificationToken,
    ownershipVerified,
    txtRecordsFound,
    probeHostname,
    ipv4Addresses,
    ipv6Addresses,
    cnameTargets,
    resolvesToHost,
    matchesExpectedIp,
    dnsStatus,
    routingNote,
    checkedAt: new Date().toISOString(),
    errors,
  };
}
