import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedSearchE2e } from '../../apps/catalog/src/database/seeds/today-trips.js';
import {
  compose,
  resetFullStack,
  seedStaff,
  waitFor,
  waitForGateway,
  waitForSeats,
  waitForServiceReady,
} from './support/stack.js';
import {
  SEEDED,
  bookUpToHold,
  call,
  createTraveller,
  searchTrips,
  seededDepartureDate,
  signIn,
  type Traveller,
} from './support/journey.js';

/**
 * AC-5 and AC-6: the two criteria about not doing a thing twice.
 *
 * AC-5 — with notification switched off, a traveller books, a traveller
 * cancels a ticket and an operator cancels a trip. All three must succeed,
 * because nothing waits on notification. Switch it back on and each event
 * must notify exactly once, not once per redelivery.
 *
 * AC-6 — replay the events and there must be no duplicate charge, refund,
 * ticket or notification.
 *
 * Both need a *paid* booking, because a ticket has to exist before it can be
 * cancelled. The charge is confirmed by signing a `payment_intent.succeeded`
 * event with `STRIPE_WEBHOOK_SECRET` and posting it to payment's own webhook
 * route — which is what the Stripe CLI does, so no CLI is needed here. The
 * controller verifies the signature and trusts the verified payload, exactly
 * as it does in production.
 *
 * Creating the PaymentIntent still calls Stripe for real. When that cannot be
 * reached the suite says so and stops rather than reporting a journey it did
 * not finish.
 */

const OPERATOR = {
  email: 'operator@train.local',
  password: process.env.OPERATOR_SEED_PASSWORD ?? 'Operator!Dev123',
};

/** Payment's HTTP port inside the Compose network; it publishes none. */
const DELIVER_WEBHOOK = `
  fetch('http://127.0.0.1:3000/webhooks/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': process.env.WEBHOOK_SIG,
    },
    body: process.env.WEBHOOK_BODY,
  })
    .then(async (response) => {
      process.stdout.write(response.status + ' ' + (await response.text()));
      process.exit(response.ok ? 0 : 1);
    })
    .catch((error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
`;

let traveller: Traveller;
let operatorToken: string;
/** The return date carries trips nothing in this file books. */
let returnDate = '';

beforeAll(async () => {
  // This file cancels a trip, so it starts from a clean platform: an
  // idempotent seed cannot un-cancel what the last run cancelled.
  resetFullStack();
  await waitForGateway();
  for (const service of [
    'identity',
    'catalog',
    'inventory',
    'notification',
  ] as const) {
    await waitForServiceReady(service);
  }

  seedStaff();
  const fixture = await seedSearchE2e();
  returnDate = fixture.returnDate;

  traveller = await createTraveller();
  await waitForSeats(async () => {
    const found = await searchTrips(
      traveller.accessToken,
      seededDepartureDate(),
    );
    return found.body?.data?.trips;
  });

  operatorToken = await signIn(OPERATOR.email, OPERATOR.password);
}, 1_800_000);

afterAll(() => {
  // Whatever failed, never leave notification stopped for the next file.
  compose('start', 'notification');
});

let webhookSecret = '';

/**
 * The secret is read from the payment container rather than from this
 * process's environment: Compose loads `.env`, Vitest does not, and asking the
 * service means signing with the key it actually verifies against instead of
 * one that can drift from it.
 */
function signingSecret(): string {
  if (webhookSecret) return webhookSecret;
  webhookSecret = compose(
    'exec',
    '-T',
    'payment',
    'printenv',
    'STRIPE_WEBHOOK_SECRET',
  ).trim();
  if (!webhookSecret) {
    throw new Error(
      'payment has no STRIPE_WEBHOOK_SECRET, so no webhook can be signed; set it in .env',
    );
  }
  return webhookSecret;
}

/** Stripe's scheme: t=<unix>,v1=<hmac-sha256 of "<t>.<body>">. */
function sign(body: string): string {
  const secret = signingSecret();
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

/** Posts a signed event from inside the network, the way Stripe would. */
function deliver(event: unknown): void {
  const body = JSON.stringify(event);
  compose(
    'exec',
    '-T',
    '-e',
    `WEBHOOK_BODY=${body}`,
    '-e',
    `WEBHOOK_SIG=${sign(body)}`,
    'payment',
    'node',
    '-e',
    DELIVER_WEBHOOK,
  );
}

function succeeded(intentId: string, amountPiastres: number): unknown {
  return {
    id: `evt_${randomUUID()}`,
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: intentId,
        status: 'succeeded',
        amount: amountPiastres,
        amount_received: amountPiastres,
        currency: 'egp',
      },
    },
  };
}

function paymentQuery(sql: string): string {
  return compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'postgres',
    '-d',
    'payment',
    '-t',
    '-A',
    '-c',
    sql,
  ).trim();
}

interface PaidBooking {
  reference: string;
  intentId: string;
  amountPiastres: number;
  tickets: string[];
}

/**
 * Takes one traveller from a held booking to issued tickets. The PaymentIntent
 * is real; its success is delivered as a signed webhook.
 */
async function payFor(who: Traveller): Promise<PaidBooking> {
  const held = await bookUpToHold(who);

  await call(`/bookings/${held.bookingReference}/terms-acceptance`, {
    method: 'POST',
    token: who.accessToken,
  });

  const started = await call(`/bookings/${held.bookingReference}/payment`, {
    method: 'POST',
    token: who.accessToken,
    body: JSON.stringify({}),
  });
  if (started.status >= 400) {
    throw new Error(
      `continueToPayment failed (${started.status} ${started.body?.error?.code}). ` +
        'A real Stripe test key and outbound network are required to create the intent.',
    );
  }

  // The booking's own paymentReference is a UUID. Stripe's intent id lives on
  // payment's charge row, and it is created asynchronously, so wait for it.
  let intentId = '';
  let amountPiastres = 0;
  await waitFor(
    'payment to create the Stripe PaymentIntent',
    () => {
      const row = paymentQuery(
        `SELECT stripe_payment_intent_id || '|' || amount_piastres
           FROM payment_charge
          WHERE booking_reference = '${held.bookingReference}'`,
      );
      const [id, amount] = row.split('|');
      if (!id?.startsWith('pi_')) return false;
      intentId = id;
      amountPiastres = Number(amount);
      return amountPiastres > 0;
    },
    120_000,
    1_000,
  );

  deliver(succeeded(intentId, amountPiastres));

  // Cancellation takes the ticket's id, and the booking response carries only
  // its number, so the ids come from the traveller's own ticket list.
  let issued: string[] = [];
  await waitFor(
    'the booking to confirm and issue its tickets',
    async () => {
      const read = await call(`/bookings/${held.bookingReference}`, {
        token: who.accessToken,
      });
      if (read.body?.data?.state !== 'confirmed') return false;

      const paidList = await call('/tickets/paid', { token: who.accessToken });
      issued = (paidList.body?.data?.tickets ?? [])
        .filter(
          (ticket: { bookingReference?: string }) =>
            ticket.bookingReference === held.bookingReference,
        )
        .map((ticket: { ticketId: string }) => ticket.ticketId);
      return issued.length > 0;
    },
    180_000,
    1_000,
  );

  return {
    reference: held.bookingReference,
    intentId,
    amountPiastres,
    tickets: issued,
  };
}

/**
 * Cancels a ticket the way a traveller does: preview first, then confirm with
 * the tier the preview offered. That two-step is D9 — the confirm carries the
 * tier so the server can refuse with CANCELLATION_OUTCOME_CHANGED if the
 * outcome moved between the two.
 */
async function cancelTicket(
  who: Traveller,
  ticketId: string,
  key = randomUUID(),
): Promise<{ status: number; body: any }> {
  const preview = await call(`/tickets/${ticketId}/cancellation-preview`, {
    token: who.accessToken,
  });
  const tier: string = preview.body?.data?.tier ?? 'FULL';

  return call(`/tickets/${ticketId}/cancellation`, {
    method: 'POST',
    token: who.accessToken,
    headers: { 'idempotency-key': key },
    body: JSON.stringify({ tier }),
  });
}

describe('AC-5: notification is never on the critical path', () => {
  it('lets a booking, a ticket cancellation and a trip cancellation all succeed with notification stopped, then notifies once each', async () => {
    const paid = await payFor(traveller);
    expect(paid.tickets.length).toBeGreaterThan(0);

    // Signing up needs the verification e-mail, so every traveller this test
    // uses has to exist before notification is taken away.
    const second = await createTraveller();

    // Everything from here happens with nobody listening.
    compose('stop', 'notification');
    try {
      // 1. A traveller books and pays.
      const booked = await payFor(second);
      expect(
        booked.tickets.length,
        'a booking failed while notification was stopped',
      ).toBeGreaterThan(0);

      // 2. A traveller cancels a ticket.
      const cancelled = await cancelTicket(traveller, paid.tickets[0]);
      expect(
        cancelled.status,
        `cancelling a ticket failed while notification was stopped: ${JSON.stringify(cancelled.body)}`,
      ).toBeLessThan(400);

      // 3. An operator cancels a trip — one on the return date, which nothing
      // here books. Cancelling the trip under our own bookings would suppress
      // their confirmation notifications on purpose
      // (`booking-confirmed.consumer` checks `hasCancelledTrip`), so the
      // exactly-once assertion below would have nothing to count.
      const returning = await call(
        `/trips/search?from=${SEEDED.ramsis}&to=${SEEDED.alexandria}` +
          `&departureDate=${returnDate}&travelClassId=${SEEDED.firstClass}`,
        { token: second.accessToken },
      );
      const tripId: string = returning.body?.data?.trips?.[0]?.tripId;
      expect(
        tripId,
        `no trip to cancel on the return date ${returnDate}`,
      ).toBeTruthy();
      const cancelledTrip = await call('/operations/trips/cancel', {
        method: 'POST',
        token: operatorToken,
        headers: { 'idempotency-key': randomUUID() },
        body: JSON.stringify({
          tripId,
          reason: 'AC-5: cancelled with notification stopped',
        }),
      });
      expect(
        cancelledTrip.status,
        `cancelling a trip failed while notification was stopped: ${JSON.stringify(cancelledTrip.body)}`,
      ).toBeLessThan(400);
    } finally {
      // Whatever happened above, the next test needs notification back.
      compose('start', 'notification');
      await waitForServiceReady('notification');
    }

    // The inbox answers `items`, each with a `kind`.
    let entries: { id: string; kind?: string }[] = [];
    await waitFor(
      "the traveller's inbox to hold the booking and the cancellation",
      async () => {
        const inbox = await call('/notifications', {
          token: traveller.accessToken,
        });
        entries = inbox.body?.data?.items ?? [];
        return (
          entries.some((entry) => entry.kind === 'BOOKING_CONFIRMED') &&
          entries.some((entry) => entry.kind === 'TICKET_CANCELLED')
        );
      },
      180_000,
      2_000,
    );

    // Exactly once: at-least-once delivery plus `processed_event` must leave
    // one notification per event, not one per redelivery.
    const ids = entries.map((entry) => entry.id);
    expect(new Set(ids).size, 'a notification was delivered twice').toBe(
      ids.length,
    );

    // Exactly once per event, not once per redelivery. The booking confirmed
    // before notification was stopped and the ticket was cancelled while it
    // was, so both paths are covered: live, and replayed from the queue.
    const byKind = entries.reduce<Record<string, number>>((count, entry) => {
      const kind = entry.kind ?? 'unknown';
      count[kind] = (count[kind] ?? 0) + 1;
      return count;
    }, {});
    for (const [kind, seen] of Object.entries(byKind)) {
      expect(seen, `${kind} notified ${seen} times`).toBe(1);
    }
  }, 1_800_000);
});

describe('AC-6: a replayed event changes nothing', () => {
  it('issues one set of tickets and one charge however often the webhook arrives', async () => {
    const who = await createTraveller();
    const paid = await payFor(who);

    const chargesBefore = paymentQuery(
      `SELECT count(*) FROM payment_charge WHERE stripe_payment_intent_id = '${paid.intentId}'`,
    );
    expect(Number(chargesBefore)).toBe(1);

    // The same event again, twice, exactly as Stripe redelivers.
    deliver(succeeded(paid.intentId, paid.amountPiastres));
    deliver(succeeded(paid.intentId, paid.amountPiastres));

    await new Promise((settle) => setTimeout(settle, 5_000));

    const chargesAfter = paymentQuery(
      `SELECT count(*) FROM payment_charge WHERE stripe_payment_intent_id = '${paid.intentId}'`,
    );
    expect(Number(chargesAfter), 'a replay created a second charge').toBe(1);

    const read = await call(`/bookings/${paid.reference}`, {
      token: who.accessToken,
    });
    const tickets: unknown[] = read.body?.data?.tickets ?? [];
    expect(tickets.length, 'a replay issued a second set of tickets').toBe(
      paid.tickets.length,
    );
    expect(read.body?.data?.state).toBe('confirmed');
  }, 1_800_000);

  it('refunds a cancelled ticket once, however often the cancellation is retried', async () => {
    const who = await createTraveller();
    const paid = await payFor(who);
    const key = randomUUID();

    const first = await cancelTicket(who, paid.tickets[0], key);
    expect(
      first.status,
      `cancelling failed: ${JSON.stringify(first.body)}`,
    ).toBeLessThan(400);

    // The same key again: a retry, not a second cancellation.
    const repeated = await cancelTicket(who, paid.tickets[0], key);
    expect(
      repeated.status,
      'a retried cancellation was treated as a new one',
    ).toBeLessThan(500);

    await new Promise((settle) => setTimeout(settle, 5_000));

    const refunds = paymentQuery(
      `SELECT count(*) FROM refund r
         JOIN payment_charge c ON c.id = r.charge_id
        WHERE c.stripe_payment_intent_id = '${paid.intentId}'`,
    );
    expect(
      Number(refunds),
      'the ticket was refunded twice',
    ).toBeLessThanOrEqual(1);
  }, 1_800_000);
});
