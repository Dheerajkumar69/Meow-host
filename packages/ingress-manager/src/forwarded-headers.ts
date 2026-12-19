import type http from 'node:http';
import net from 'node:net';

const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const UNTRUSTED_CLIENT_FORWARDING_HEADERS: ReadonlySet<string> = new Set([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'forwarded',
]);

function ipv4ToInt(ip: string): number {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return (((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0);
}

function expandIpv6(raw: string): number[] | null {
  const cleaned = raw.split('%')[0]!.toLowerCase();
  let working = cleaned;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const v4Int = ipv4ToInt(v4Part);
    working = `${working.slice(0, lastColon + 1)}${((v4Int >>> 16) & 0xffff).toString(16)}:${(v4Int & 0xffff).toString(16)}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const out: number[] = [];
    for (const part of seg.split(':')) {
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
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function groupsToBigInt(groups: number[]): bigint {
  let result = 0n;
  for (const g of groups) {
    result = (result << 16n) | BigInt(g);
  }
  return result;
}

export function normalizeIpAddress(rawIp: string | undefined): string {
  if (!rawIp) return 'unknown';
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '');
  if (net.isIPv4(trimmed)) return trimmed;
  if (net.isIPv6(trimmed)) {
    const groups = expandIpv6(trimmed);
    if (
      groups &&
      groups.slice(0, 5).every((g) => g === 0) &&
      groups[5] === 0xffff
    ) {
      const hi = groups[6]!;
      const lo = groups[7]!;
      return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
    }
    return trimmed.toLowerCase();
  }
  return trimmed;
}

export function isLoopbackAddress(rawHost: string): boolean {
  const cleaned = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (cleaned === 'localhost') return true;
  const normalized = normalizeIpAddress(cleaned);
  if (net.isIPv4(normalized)) {
    return normalized.startsWith('127.');
  }
  if (net.isIPv6(normalized)) {
    const groups = expandIpv6(normalized);
    return groups !== null && groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  }
  return false;
}

export function isIpInCidr(rawIp: string, cidr: string): boolean {
  const ip = normalizeIpAddress(rawIp);
  const slashIdx = cidr.indexOf('/');
  const baseRaw = (slashIdx === -1 ? cidr : cidr.slice(0, slashIdx)).trim().replace(/^\[|\]$/g, '');
  const base = normalizeIpAddress(baseRaw);

  const ipVer = net.isIP(ip);
  const baseVer = net.isIP(base);
  if (ipVer === 0 || baseVer === 0 || ipVer !== baseVer) return false;

  if (ipVer === 4) {
    const prefix = slashIdx === -1 ? 32 : Number.parseInt(cidr.slice(slashIdx + 1), 10);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
  }

  const prefix = slashIdx === -1 ? 128 : Number.parseInt(cidr.slice(slashIdx + 1), 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
  const ipGroups = expandIpv6(ip);
  const baseGroups = expandIpv6(base);
  if (!ipGroups || !baseGroups) return false;
  const shift = BigInt(128 - prefix);
  return (groupsToBigInt(ipGroups) >> shift) === (groupsToBigInt(baseGroups) >> shift);
}

export function isTrustedProxy(
  remoteAddress: string | undefined,
  trustUpstreamProxy: boolean,
  trustedProxyCidrs: readonly string[],
): boolean {
  if (!trustUpstreamProxy || !remoteAddress) return false;
  const normalized = normalizeIpAddress(remoteAddress);
  if (net.isIP(normalized) === 0) return false;
  return trustedProxyCidrs.some((cidr) => isIpInCidr(normalized, cidr));
}

export function resolveClientIp(
  req: http.IncomingMessage,
  trustUpstreamProxy: boolean,
  trustedProxyCidrs: readonly string[],
): string {
  const peerIp = normalizeIpAddress(req.socket?.remoteAddress);
  if (!isTrustedProxy(peerIp, trustUpstreamProxy, trustedProxyCidrs)) {
    return peerIp;
  }

  const xff = req.headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : xff;
  if (first) {
    const candidate = normalizeIpAddress(first.split(',')[0]);
    if (net.isIP(candidate) !== 0) {
      return candidate;
    }
  }

  const xReal = req.headers['x-real-ip'];
  const realCandidate = Array.isArray(xReal) ? xReal[0] : xReal;
  if (realCandidate) {
    const candidate = normalizeIpAddress(realCandidate);
    if (net.isIP(candidate) !== 0) {
      return candidate;
    }
  }

  return peerIp;
}

const HOST_PATTERN = /^[a-z0-9.-]+$/;

export function normalizeHostHeader(rawHost: string | undefined): {
  hostname: string;
  hostHeader: string;
  port: string | null;
} | null {
  if (!rawHost) return null;
  if (/[\r\n\0\s/\\@]/.test(rawHost)) return null;

  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return null;

  // Handle IPv6 literal host header like [::1]:8080
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const literal = trimmed.slice(1, closeIdx);
    if (!net.isIPv6(literal)) return null;
    const rest = trimmed.slice(closeIdx + 1);
    let port: string | null = null;
    if (rest.startsWith(':')) {
      const p = rest.slice(1);
      if (!/^\d{1,5}$/.test(p)) return null;
      port = p;
    } else if (rest !== '') {
      return null;
    }
    return {
      hostname: literal,
      hostHeader: port ? `[${literal}]:${port}` : `[${literal}]`,
      port,
    };
  }

  const colonIdx = trimmed.lastIndexOf(':');
  let hostPart = trimmed;
  let port: string | null = null;
  if (colonIdx !== -1) {
    const p = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(p)) return null;
    const portNum = Number.parseInt(p, 10);
    if (portNum < 1 || portNum > 65535) return null;
    port = p;
    hostPart = trimmed.slice(0, colonIdx);
  }

  const hostname = hostPart.replace(/\.$/, '');
  if (!hostname || hostname.length > 253 || !HOST_PATTERN.test(hostname)) {
    return null;
  }

  return {
    hostname,
    hostHeader: port ? `${hostname}:${port}` : hostname,
    port,
  };
}

export function stripHopByHopHeaders(
  headers: http.IncomingHttpHeaders,
  options: { preserveUpgrade?: boolean } = {},
): http.OutgoingHttpHeaders {
  const connectionHeader = headers.connection;
  const connectionTokens = new Set<string>();
  if (connectionHeader) {
    const raw = Array.isArray(connectionHeader) ? connectionHeader.join(',') : connectionHeader;
    for (const token of raw.split(',')) {
      const t = token.trim().toLowerCase();
      if (t) connectionTokens.add(t);
    }
  }

  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (options.preserveUpgrade && (lower === 'connection' || lower === 'upgrade')) {
      (out as Record<string, string | string[]>)[lower] = value;
      continue;
    }
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    out[lower] = value;
  }
  return out;
}

export function sanitizeHeaderValue(value: string): string | null {
  if (/[\r\n\0]/.test(value)) return null;
  return value;
}

export function buildForwardedHeaders(params: {
  req: http.IncomingMessage;
  isTls: boolean;
  localPort: number | null;
  hostHeader: string;
  trustUpstreamProxy: boolean;
  trustedProxyCidrs: readonly string[];
  preserveUpgrade?: boolean;
}): http.OutgoingHttpHeaders {
  const out = stripHopByHopHeaders(params.req.headers, {
    ...(params.preserveUpgrade !== undefined ? { preserveUpgrade: params.preserveUpgrade } : {}),
  });

  const peerIp = normalizeIpAddress(params.req.socket?.remoteAddress);
  const trusted = isTrustedProxy(peerIp, params.trustUpstreamProxy, params.trustedProxyCidrs);

  if (!trusted) {
    for (const h of UNTRUSTED_CLIENT_FORWARDING_HEADERS) {
      delete out[h];
    }
  }

  const protoHeader = trusted ? params.req.headers['x-forwarded-proto'] : undefined;
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const proto =
    rawProto && (rawProto.trim().toLowerCase() === 'https' || rawProto.trim().toLowerCase() === 'http')
      ? rawProto.trim().toLowerCase()
      : params.isTls
        ? 'https'
        : 'http';

  const priorXffRaw = trusted ? params.req.headers['x-forwarded-for'] : undefined;
  const priorXff = Array.isArray(priorXffRaw) ? priorXffRaw.join(', ') : priorXffRaw;
  const xff = priorXff && priorXff.trim() !== '' ? `${priorXff.trim()}, ${peerIp}` : peerIp;

  const priorHostRaw = trusted ? params.req.headers['x-forwarded-host'] : undefined;
  const priorHost = Array.isArray(priorHostRaw) ? priorHostRaw[0] : priorHostRaw;
  const fHost =
    priorHost && sanitizeHeaderValue(priorHost.trim()) ? priorHost.trim() : params.hostHeader;

  const priorPortRaw = trusted ? params.req.headers['x-forwarded-port'] : undefined;
  const priorPort = Array.isArray(priorPortRaw) ? priorPortRaw[0] : priorPortRaw;
  const fPort =
    priorPort && /^\d{1,5}$/.test(priorPort.trim())
      ? priorPort.trim()
      : String(params.localPort ?? (proto === 'https' ? 443 : 80));

  out['host'] = params.hostHeader;
  out['x-forwarded-for'] = xff;
  out['x-forwarded-proto'] = proto;
  out['x-forwarded-host'] = fHost;
  out['x-forwarded-port'] = fPort;
  out['x-real-ip'] = trusted && typeof params.req.headers['x-real-ip'] === 'string' && net.isIP(normalizeIpAddress(params.req.headers['x-real-ip'])) !== 0
    ? normalizeIpAddress(params.req.headers['x-real-ip'])
    : peerIp;

  const safeFor = peerIp.includes(':') ? `"[${peerIp}]"` : peerIp;
  const forwardedEntry = `for=${safeFor};proto=${proto};host="${fHost.replace(/"/g, '')}"`;
  const priorForwarded = trusted ? params.req.headers['forwarded'] : undefined;
  out['forwarded'] =
    typeof priorForwarded === 'string' && priorForwarded.trim() !== ''
      ? `${priorForwarded.trim()}, ${forwardedEntry}`
      : forwardedEntry;

  return out;
}
