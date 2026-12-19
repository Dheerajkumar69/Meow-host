import type { RestartPolicy } from '@meowdeploy/shared';

export interface RestartTrackerOptions {
  policy: RestartPolicy;
  maxRestarts: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  stableUptimeMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export type RestartDecision =
  | { shouldRestart: true; attempt: number; delayMs: number }
  | { shouldRestart: false; reason: 'policy_never' | 'clean_exit' | 'limit_exceeded' };

export class RestartTracker {
  public readonly policy: RestartPolicy;
  public readonly maxRestarts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly stableUptimeMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;

  private consecutiveFailures = 0;
  private lastStartMs: number | null = null;

  constructor(options: RestartTrackerOptions) {
    this.policy = options.policy;
    this.maxRestarts = Math.max(0, Math.trunc(options.maxRestarts));
    this.baseDelayMs = Math.max(50, options.baseDelayMs ?? 1_000);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? 60_000);
    this.stableUptimeMs = Math.max(1_000, options.stableUptimeMs ?? 60_000);
    this.jitterRatio = Math.min(Math.max(0, options.jitterRatio ?? 0.2), 0.5);
    this.random = options.random ?? Math.random;
  }

  public markStarted(nowMs = Date.now()): void {
    this.lastStartMs = nowMs;
  }

  public get attempts(): number {
    return this.consecutiveFailures;
  }

  public reset(): void {
    this.consecutiveFailures = 0;
  }

  public recordExit(exitCode: number | null, nowMs = Date.now()): RestartDecision {
    if (this.lastStartMs !== null && nowMs - this.lastStartMs >= this.stableUptimeMs) {
      this.consecutiveFailures = 0;
    }

    if (this.policy === 'never') {
      return { shouldRestart: false, reason: 'policy_never' };
    }

    const cleanExit = exitCode === 0;
    if (this.policy === 'on_failure' && cleanExit) {
      return { shouldRestart: false, reason: 'clean_exit' };
    }

    if (this.consecutiveFailures >= this.maxRestarts) {
      return { shouldRestart: false, reason: 'limit_exceeded' };
    }

    const attempt = this.consecutiveFailures + 1;
    const rawDelay = Math.min(this.baseDelayMs * 2 ** (attempt - 1), this.maxDelayMs);
    const jitter = Math.round(rawDelay * this.jitterRatio * this.random());
    this.consecutiveFailures = attempt;

    return {
      shouldRestart: true,
      attempt,
      delayMs: Math.min(rawDelay + jitter, this.maxDelayMs),
    };
  }
}
