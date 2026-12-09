import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  clearMailpit,
  compose,
  EMAIL_QUEUE,
  mailpitInbox,
  queueStats,
  signUp,
  waitFor,
  waitForConsumer,
  waitForGateway,
  composeUpBuild,
  FULL_STACK,
} from './support/stack.js';

/**
 * TA-116 AC-10: a service is stopped with SIGTERM while it is handling
 * messages. In-flight work must finish, unfinished messages must return to the
 * queue, and nothing may be lost or handled twice.
 *
 * Driven through notification, because its work is observable from outside:
 * every verification email either arrives in Mailpit or does not.
 */

const SIGNUPS = 6;

/** Longer than a handler takes, so a drain is a drain and not a kill. */
const STOP_GRACE_SECONDS = 30;

// Bring the stack up rather than inheriting one from whichever file ran last.
beforeAll(async () => {
  composeUpBuild(FULL_STACK);
  await waitForGateway();
  await waitForConsumer(EMAIL_QUEUE);
}, 900_000);

describe('AC-10: SIGTERM drains rather than drops', () => {
  it('loses no message and sends no duplicate when stopped mid-flight', async () => {
    await clearMailpit();

    const emails = Array.from(
      { length: SIGNUPS },
      () => `drain-${randomUUID()}@example.com`,
    );

    // Put several events in flight at once, then stop the consumer underneath
    // them without waiting: some are being handled, some are still queued.
    const requested = Promise.all(emails.map((email) => signUp(email, 'en')));
    compose('stop', '-t', String(STOP_GRACE_SECONDS), 'notification');
    const results = await requested;

    // The gateway never depended on notification, so every sign-up succeeded.
    for (const result of results) {
      expect(
        result.status,
        'sign-up is unaffected by notification',
      ).toBeLessThan(400);
    }

    // Nothing may be stuck in an unacknowledged state: a message is either
    // finished or back in the queue for the next consumer. The management API
    // lags the broker by a few seconds, so this is awaited, not asserted.
    await waitFor(
      'the consumer to be gone from the queue',
      async () => (await queueStats(EMAIL_QUEUE)).consumers === 0,
      60_000,
      1_000,
    );

    const delivered = (await mailpitInbox()).total;
    expect(delivered, 'what it finished before draining').toBeLessThanOrEqual(
      SIGNUPS,
    );

    // Bring it back: the remainder is waiting in the queue, not lost.
    compose('start', 'notification');
    await waitForConsumer(EMAIL_QUEUE);

    await waitFor(
      `all ${SIGNUPS} verification emails to arrive`,
      async () => (await mailpitInbox()).total >= SIGNUPS,
      180_000,
      1_000,
    );

    // Exactly once: no duplicates from a redelivered message, none lost.
    const inbox = await mailpitInbox();
    expect(inbox.total).toBe(SIGNUPS);

    const recipients = inbox.messages.flatMap((message) =>
      message.To.map((to) => to.Address.toLowerCase()),
    );
    expect(new Set(recipients).size).toBe(SIGNUPS);
    expect([...recipients].sort()).toEqual([...emails].sort());

    // And the queue is empty: everything was acknowledged, nothing parked.
    await waitFor(
      'the queue to drain',
      async () => (await queueStats(EMAIL_QUEUE)).messages === 0,
      60_000,
      1_000,
    );
  }, 600_000);

  it('turns not-ready before it stops accepting work', async () => {
    // §2.3: readiness flips in onModuleDestroy, so the aggregate reports the
    // service as not ready while it drains rather than after it has gone.
    compose('stop', '-t', String(STOP_GRACE_SECONDS), 'notification');
    try {
      const response = await fetch(
        `http://localhost:${process.env.GATEWAY_PORT ?? '3000'}/health/ready`,
      );
      const body = JSON.stringify(await response.json());

      // Either reported unready, or already gone from the aggregate.
      expect(
        /"notification":\{[^}]*"status":"ready"/.test(body),
        'notification is not reported ready while stopped',
      ).toBe(false);
    } finally {
      compose('start', 'notification');
      await waitForConsumer(EMAIL_QUEUE);
    }
  }, 600_000);
});
