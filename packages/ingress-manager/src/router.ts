import type { IngressRoute } from './types.js';

interface WildcardEntry {
  suffix: string; // e.g. ".example.com"
  depth: number;
  route: IngressRoute;
}

export interface RouteTableSnapshot {
  exact: ReadonlyMap<string, IngressRoute>;
  wildcards: readonly WildcardEntry[];
  routes: readonly IngressRoute[];
  createdAt: string;
}

function buildSnapshot(routes: readonly IngressRoute[]): RouteTableSnapshot {
  const exact = new Map<string, IngressRoute>();
  const wildcards: WildcardEntry[] = [];
  const normalizedRoutes: IngressRoute[] = [];

  for (const route of routes) {
    const host = route.hostname.trim().toLowerCase().replace(/\.$/, '');
    const normalized: IngressRoute = { ...route, hostname: host };
    normalizedRoutes.push(normalized);

    if (normalized.isWildcard && host.startsWith('*.')) {
      const base = host.slice(2);
      wildcards.push({
        suffix: `.${base}`,
        depth: base.split('.').length,
        route: normalized,
      });
    } else {
      exact.set(host, normalized);
    }
  }

  // Deepest wildcard wins (e.g. *.api.example.com beats *.example.com).
  wildcards.sort((a, b) => b.depth - a.depth || b.suffix.length - a.suffix.length);

  return {
    exact,
    wildcards,
    routes: normalizedRoutes,
    createdAt: new Date().toISOString(),
  };
}

export function matchRoute(snapshot: RouteTableSnapshot, hostname: string): IngressRoute | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return null;

  const exactMatch = snapshot.exact.get(host);
  if (exactMatch) return exactMatch;

  for (const entry of snapshot.wildcards) {
    // Wildcard *.example.com must match sub.example.com, never apex example.com.
    if (host.endsWith(entry.suffix) && host.length > entry.suffix.length) {
      return entry.route;
    }
  }

  return null;
}

export class AtomicRouter {
  private snapshot: RouteTableSnapshot;

  constructor(initialRoutes: readonly IngressRoute[] = []) {
    this.snapshot = buildSnapshot(initialRoutes);
  }

  public getSnapshot(): RouteTableSnapshot {
    return this.snapshot;
  }

  public swap(routes: readonly IngressRoute[]): RouteTableSnapshot {
    this.snapshot = buildSnapshot(routes);
    return this.snapshot;
  }

  public match(hostname: string): IngressRoute | null {
    return matchRoute(this.snapshot, hostname);
  }

  public getRouteCount(): number {
    return this.snapshot.routes.length;
  }

  public getStaticRouteCount(): number {
    return this.snapshot.routes.filter((r) => r.kind === 'static').length;
  }

  public getProxyRouteCount(): number {
    return this.snapshot.routes.filter((r) => r.kind === 'proxy').length;
  }
}
