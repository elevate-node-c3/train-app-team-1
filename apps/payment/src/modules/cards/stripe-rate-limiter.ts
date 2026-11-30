export class StripeRateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Stripe rate limit exceeded; retry in ${retryAfterMs}ms`);
    this.name = 'StripeRateLimitedError';
  }
}

/**
 * Token-bucket + concurrency gate for Stripe refund bursts.
 *
 * Stripe enforces 25 req/s in Sandbox (and 25 req/s per individual endpoint in
 * Live) plus a 50-request concurrency ceiling; defaulting to 20 req/s and 5
 * concurrent dispatches keeps bursts inside Stripe's budget while handling
 * any residual 429 cleanly.
 */
export class StripeRateLimiter {
  private tokens: number;
  private lastRefillMs: number;
  private inFlight = 0;
  private queue: Array<() => void> = [];
  private drainTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly ratePerSecond: number = 20,
    private readonly maxConcurrent: number = 5,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.tokens = this.ratePerSecond;
    this.lastRefillMs = this.nowMs();
  }

  acquire(): Promise<() => void> {
    if (this.tryTake()) {
      return Promise.resolve(() => this.release());
    }
    return new Promise<() => void>((resolve) => {
      this.queue.push(() => resolve(() => this.release()));
      this.scheduleDrain();
    });
  }

  private tryTake(): boolean {
    this.refill();
    if (this.tokens < 1 || this.inFlight >= this.maxConcurrent) {
      return false;
    }
    this.tokens -= 1;
    this.inFlight += 1;
    return true;
  }

  private release(): void {
    if (this.inFlight > 0) this.inFlight -= 1;
    this.drain();
  }

  private refill(): void {
    const now = this.nowMs();
    const elapsedMs = Math.max(0, now - this.lastRefillMs);
    if (elapsedMs === 0) return;
    const added = (elapsedMs / 1000) * this.ratePerSecond;
    if (added > 0) {
      this.tokens = Math.min(this.ratePerSecond, this.tokens + added);
      this.lastRefillMs = now;
    }
  }

  private drain(): void {
    while (this.queue.length > 0 && this.tryTake()) {
      const next = this.queue.shift();
      next?.();
    }
    if (this.queue.length > 0) {
      this.scheduleDrain();
    }
  }

  private scheduleDrain(): void {
    if (this.drainTimer) return;
    const waitMs = Math.max(
      10,
      Math.ceil((1 / Math.max(1, this.ratePerSecond)) * 1000),
    );
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      this.drain();
    }, waitMs);
    this.drainTimer.unref();
  }
}
