import { describe, expect, it } from 'vitest';

import {
  StripeRateLimitedError,
  StripeRateLimiter,
} from './stripe-rate-limiter.js';

describe('StripeRateLimiter', () => {
  it('permits bursts within token capacity and throttles beyond it until refill', async () => {
    let now = 1_000;
    const limiter = new StripeRateLimiter(3, 5, () => now);

    const r1 = await limiter.acquire();
    const r2 = await limiter.acquire();
    const r3 = await limiter.acquire();
    r1();
    r2();
    r3();

    let resolved4 = false;
    const p4 = limiter.acquire().then((release) => {
      resolved4 = true;
      release();
    });
    await Promise.resolve();
    expect(resolved4).toBe(false);

    now += 400; // refills ~1.2 tokens
    await new Promise((r) => setTimeout(r, 380));
    await p4;
    expect(resolved4).toBe(true);
  });

  it('caps simultaneous in-flight calls at maxConcurrent', async () => {
    const limiter = new StripeRateLimiter(100, 2);

    const r1 = await limiter.acquire();
    const r2 = await limiter.acquire();

    let thirdAcquired = false;
    const p3 = limiter.acquire().then((release) => {
      thirdAcquired = true;
      release();
    });
    await Promise.resolve();
    expect(thirdAcquired).toBe(false);

    r1();
    await p3;
    expect(thirdAcquired).toBe(true);
    r2();
  });

  it('exposes retryAfterMs on StripeRateLimitedError', () => {
    const error = new StripeRateLimitedError(1500);
    expect(error.retryAfterMs).toBe(1500);
    expect(error.name).toBe('StripeRateLimitedError');
  });
});

