import dns from 'node:dns';
import net from 'node:net';
import { SsrfBlockedError } from '@meowdeploy/shared';

const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function ipv4ToInt(ip: string): number {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return (
    ((octets[0]! << 24) |
      (octets[1]! << 16) |
      (octets[2]! << 8) |
      octets[3]!) >>>
    0
  );
}

function isInIpv4Cidr(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (ipv4ToInt(baseIp) & mask);
}

const BLOCKED_IPV4_CIDRS: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],       // "This" network
  ['10.0.0.0', 8],      // RFC1918 private
  ['100.64.0.0', 10],   // Carrier-grade NAT
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local & cloud metadata
  ['172.16.0.0', 12],   // RFC1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.168.0.0', 16],  // RFC1918 private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4],     // Reserved / future use
  ['255.255.255.255', 32],
];

function expandIpv6(ip: string): number[] | null {
  const cleaned = ip.split('%')[0]!.toLowerCase();
  let working = cleaned;

  // Handle trailing dotted IPv4 inside IPv6 (e.g. ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (net.isIPv4(v4Part)) {
      const v4Int = ipv4ToInt(v4Part);
      const hi = ((v4Int >>> 16) & 0xffff).toString(16);
      const lo = (v4Int & 0xffff).toString(16);
      working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
    } else {
      return null;
    }
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseGroups(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(halves[0]!);
  const right = parseGroups(halves[1]!);
  if (!left || !right || left.length + right.length >= 8) return null;
  const missing = 8 - left.length - right.length;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => isInIpv4Cidr(ipInt, base, prefix));
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(ip);

  if (version === 4) {
    return isBlockedIpv4(ip);
  }

  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true; // Fail closed on unparseable IPv6

    const allZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
    // ::/128 (unspecified) or ::1/128 (loopback)
    if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (
      groups.slice(0, 5).every((g) => g === 0) &&
      groups[5] === 0xffff
    ) {
      return isBlockedIpv4(groupsToIpv4(groups[6]!, groups[7]!));
    }
    // ::/96 (deprecated IPv4-compatible IPv6)
    if (groups.slice(0, 6).every((g) => g === 0)) {
      return isBlockedIpv4(groupsToIpv4(groups[6]!, groups[7]!));
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups.slice(2, 6).every((g) => g === 0)
    ) {
      return isBlockedIpv4(groupsToIpv4(groups[6]!, groups[7]!));
    }
    // 2002::/16 (6to4 embedding IPv4 in groups 1 and 2)
    if (groups[0] === 0x2002) {
      return isBlockedIpv4(groupsToIpv4(groups[1]!, groups[2]!));
    }
    // 2001::/32 (Teredo tunneling)
    if (groups[0] === 0x2001 && groups[1] === 0x0000) {
      return true;
    }
    // 2001:db8::/32 (Documentation)
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
      return true;
    }
    // fc00::/7 (Unique Local Address)
    if ((groups[0]! & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 (Link-local)
    if ((groups[0]! & 0xffc0) === 0xfe80) {
      return true;
    }
    // ff00::/8 (Multicast)
    if ((groups[0]! & 0xff00) === 0xff00) {
      return true;
    }

    return false;
  }

  // Non-IP string fails closed
  return true;
}

export interface DnsLookupResult {
  address: string;
  family: number;
}

export type DnsResolverFn = (hostname: string) => Promise<DnsLookupResult[]>;

const defaultDnsResolver: DnsResolverFn = async (hostname: string) => {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
};

export interface UrlValidationOptions {
  allowedProtocols?: readonly ('http:' | 'https:')[];
  allowCredentials?: boolean;
  dnsResolver?: DnsResolverFn;
}

export interface ValidatedOutboundUrl {
  url: URL;
  resolvedAddresses: DnsLookupResult[];
}

export async function validateOutboundUrl(
  rawUrl: string,
  options: UrlValidationOptions = {},
): Promise<ValidatedOutboundUrl> {
  if (!rawUrl || rawUrl.includes('\0') || /[\r\n]/.test(rawUrl)) {
    throw new SsrfBlockedError('Outbound URL is invalid or contains control characters.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Outbound URL could not be parsed.');
  }

  const allowedProtocols = options.allowedProtocols ?? ['http:', 'https:'];
  if (!allowedProtocols.includes(parsed.protocol as 'http:' | 'https:')) {
    throw new SsrfBlockedError(
      `URL protocol '${parsed.protocol}' is not allowed.`,
      `Blocked protocol ${parsed.protocol}`,
    );
  }

  if (!options.allowCredentials && (parsed.username !== '' || parsed.password !== '')) {
    throw new SsrfBlockedError('URLs with embedded credentials are not allowed.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostname) {
    throw new SsrfBlockedError('Outbound URL is missing a hostname.');
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.internal')
  ) {
    throw new SsrfBlockedError(
      'Outbound request target hostname is blocked.',
      `Blocked hostname ${hostname}`,
    );
  }

  // Literal IP address check
  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new SsrfBlockedError(
        'Outbound request to a private, loopback, or reserved IP address is blocked.',
        `Blocked literal IP ${hostname}`,
      );
    }
    return {
      url: parsed,
      resolvedAddresses: [{ address: hostname, family: net.isIP(hostname) }],
    };
  }

  const resolver = options.dnsResolver ?? defaultDnsResolver;
  let addresses: DnsLookupResult[];
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new SsrfBlockedError(
      'Outbound hostname could not be resolved.',
      `DNS lookup failed for ${hostname}`,
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new SsrfBlockedError(
      'Outbound hostname did not resolve to any IP address.',
      `Empty DNS result for ${hostname}`,
    );
  }

  for (const record of addresses) {
    if (isBlockedIpAddress(record.address)) {
      throw new SsrfBlockedError(
        'Outbound request resolved to a blocked IP address.',
        `Hostname ${hostname} resolved to blocked IP ${record.address}`,
      );
    }
  }

  return { url: parsed, resolvedAddresses: addresses };
}

export interface SafeFetchOptions extends UrlValidationOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  maxRedirects?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  headers: Headers;
  body: Buffer;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxResponseBytes = options.maxResponseBytes ?? 10 * 1024 * 1024;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let currentUrl = rawUrl;
  let method = options.method ?? 'GET';
  let body = options.body;
  let currentHeaders = options.headers ? { ...options.headers } : undefined;

  try {
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
      const validated = await validateOutboundUrl(currentUrl, options);

      const init: RequestInit = {
        method,
        redirect: 'manual',
        signal: controller.signal,
        ...(currentHeaders ? { headers: currentHeaders } : {}),
        ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
      };

      const response = await fetchFn(validated.url.toString(), init);

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          throw new SsrfBlockedError('Redirect response is missing a Location header.');
        }
        if (redirectCount >= maxRedirects) {
          throw new SsrfBlockedError('Too many redirects while fetching outbound URL.');
        }

        // Discard redirect body to free the socket cleanly
        await response.body?.cancel().catch(() => {});

        const nextParsed = new URL(location, validated.url);
        // Strip sensitive auth headers when following cross-origin redirects.
        if (nextParsed.origin !== validated.url.origin && currentHeaders) {
          const sanitized: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            const lower = k.toLowerCase();
            if (lower !== 'authorization' && lower !== 'cookie' && lower !== 'proxy-authorization') {
              sanitized[k] = v;
            }
          }
          currentHeaders = sanitized;
        }
        currentUrl = nextParsed.toString();
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }

      const contentLength = response.headers.get('content-length');
      if (contentLength) {
        const declaredSize = Number.parseInt(contentLength, 10);
        if (Number.isFinite(declaredSize) && declaredSize > maxResponseBytes) {
          await response.body?.cancel().catch(() => {});
          throw new SsrfBlockedError(
            `Outbound response exceeds maximum allowed size of ${maxResponseBytes} bytes.`,
          );
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > maxResponseBytes) {
            await reader.cancel().catch(() => {});
            throw new SsrfBlockedError(
              `Outbound response exceeds maximum allowed size of ${maxResponseBytes} bytes.`,
            );
          }
          chunks.push(Buffer.from(value));
        }
      }

      return {
        url: validated.url.toString(),
        status: response.status,
        headers: response.headers,
        body: Buffer.concat(chunks, totalBytes),
      };
    }

    throw new SsrfBlockedError('Too many redirects while fetching outbound URL.');
  } finally {
    clearTimeout(timer);
  }
}
