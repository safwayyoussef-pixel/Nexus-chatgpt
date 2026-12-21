export type CircuitState = "closed" | "open" | "half-open";

/** Per-provider circuit breaker: stops hammering a provider that is clearly down. */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  constructor(
    private readonly threshold = 4,
    private readonly cooldownMs = 30_000,
    private readonly clock: () => number = Date.now,
  ) {}
  get state(): CircuitState {
    if (this.failures < this.threshold) return "closed";
    return this.clock() - this.openedAt >= this.cooldownMs ? "half-open" : "open";
  }
  /** True when a request may be attempted (closed, or one probe when half-open). */
  canAttempt(): boolean { return this.state !== "open"; }
  recordSuccess(): void { this.failures = 0; }
  recordFailure(): void {
    this.failures++;
    if (this.failures >= this.threshold) this.openedAt = this.clock();
  }
  get consecutiveFailures(): number { return this.failures; }
  msUntilRetry(): number { return this.state === "open" ? Math.max(0, this.cooldownMs - (this.clock() - this.openedAt)) : 0; }
}
