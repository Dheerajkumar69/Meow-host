export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  resetAtMs: number;
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

export class BoundedRateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(options: { windowMs?: number; maxEntries?: number } = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.cleanupTimer = setInterval(() => this.sweep(), Math.min(this.windowMs, 60_000));
    this.cleanupTimer.unref();
  }

  public check(key: string, limit: number, nowMs = Date.now()): RateLimitResult {
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAtMs <= nowMs) {
      // Evict oldest entry when bounded capacity is reached.
      if (!existing && this.buckets.size >= this.maxEntries) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      const entry: BucketEntry = { count: 1, resetAtMs: nowMs + this.windowMs };
      this.buckets.set(key, entry);
      return {
        allowed: 1 <= limit,
        remaining: Math.max(0, limit - 1),
        limit,
        resetAtMs: entry.resetAtMs,
      };
    }

    // Refresh insertion order so active keys are not evicted first.
    this.buckets.delete(key);
    existing.count += 1;
    this.buckets.set(key, existing);

    return {
      allowed: existing.count <= limit,
      remaining: Math.max(0, limit - existing.count),
      limit,
      resetAtMs: existing.resetAtMs,
    };
  }

  public sweep(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.buckets) {
      if (entry.resetAtMs <= nowMs) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public get size(): number {
    return this.buckets.size;
  }

  public dispose(): void {
    clearInterval(this.cleanupTimer);
    this.buckets.clear();
  }
}
