import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode } from '@app/contracts';
import {
  FULL_STACK,
  GATEWAY_2_URL,
  GATEWAY_URL,
  compose,
  composeUpBuild,
  waitForGateway,
  waitForGatewayAt,
} from './support/stack.js';

/**
 * The rate limits are one budget per caller, not one per gateway (§10.E).
 *
 * The proof is that the second instance refuses a request it never counted
 * itself: the first instance spends the budget, and the very next request to
 * the second one is already 429. Two separate counters would hand it a whole
 * fresh budget and answer 200.
 *
 * The probe is `GET /stations`, not sign-in. Sign-in also answers 429 from its
 * own database-backed lockout, which trips one attempt *before* the limiter,
 * so its refusal would prove nothing about the shared counter. Stations is
 * public, has no lockout and no identity-side policy, so its only source of a
 * 429 is the limiter. Which routes must carry a budget at all — sign-in,
 * resend, search and holds — is asserted in
 * `test/unit/route-access-levels.spec.ts`; this file tests the mechanism they
 * all share.
 */

const STATIONS_LIMIT = 60;
const STATIONS_WINDOW_SECONDS = 60;

/**
 * Load runs widen every budget, which would make this test send thousands of
 * requests to find the edge. Fail with the reason rather than crawl.
 */
const MULTIPLIER = Number(process.env.RATE_LIMIT_MULTIPLIER ?? '1');

interface Attempt {
  status: number;
  code?: string;
  retryAfter: string | null;
}

async function listStations(baseUrl: string): Promise<Attempt> {
  const response = await fetch(`${baseUrl}/api/v1/stations`, {
    headers: { 'accept-language': 'en' },
  });
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string };
  } | null;

  return {
    status: response.status,
    code: body?.error?.code,
    retryAfter: response.headers.get('retry-after'),
  };
}

/**
 * Spends the budget on one instance. The bucket is keyed on the caller's
 * address, which this machine shares with anything else that just called, so
 * the edge is found rather than assumed.
 */
async function spendBudget(baseUrl: string): Promise<Attempt> {
  for (let i = 0; i < STATIONS_LIMIT + 2; i += 1) {
    const attempt = await listStations(baseUrl);
    if (attempt.status === 429) return attempt;
  }
  throw new Error(
    `${baseUrl} never refused a request in ${STATIONS_LIMIT + 2} attempts`,
  );
}

describe('Rate limits are shared across gateway instances (§10.E)', () => {
  beforeAll(async () => {
    // The whole stack, not just the two gateways: bringing up a subset would
    // leave a partial stack behind for whichever spec runs next, and
    // `gateway-2` is named explicitly because a profiled service starts by
    // name without enabling its profile.
    composeUpBuild([...FULL_STACK, 'gateway-2']);
    await waitForGateway();
    await waitForGatewayAt(GATEWAY_2_URL);
  }, 900_000);

  afterAll(() => {
    // The second instance is this file's alone; the rest of the stack stays up.
    compose('rm', '-sf', 'gateway-2');
  });

  it('refuses on the second instance the budget the first one spent', async () => {
    expect(
      MULTIPLIER,
      'reset RATE_LIMIT_MULTIPLIER to 1 before running this test',
    ).toBe(1);

    const refusedByFirst = await spendBudget(GATEWAY_URL);
    expect(refusedByFirst.status).toBe(429);

    // The budget is gone. A second instance with its own counter would serve
    // this; with a shared one it must refuse immediately.
    const onSecond = await listStations(GATEWAY_2_URL);

    expect(onSecond.status).toBe(429);
    expect(onSecond.code).toBe(ErrorCode.RATE_LIMITED);
  });

  it('answers a limited request with a retry hint', async () => {
    // The window from the previous test is still closed, so one call is enough.
    const limited = await listStations(GATEWAY_2_URL);

    expect(limited.status).toBe(429);
    expect(limited.code).toBe(ErrorCode.RATE_LIMITED);
    expect(limited.retryAfter).toBe(String(STATIONS_WINDOW_SECONDS));
  });
});
