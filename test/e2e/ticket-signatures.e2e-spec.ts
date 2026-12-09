import { createHmac, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { seedSearchE2e } from '../../apps/catalog/src/database/seeds/today-trips.js';
import {
  CONDUCTOR_SEED_EMAIL,
  CONDUCTOR_SEED_PASSWORD,
  compose,
  resetFullStack,
  seedStaff,
  waitFor,
  waitForGateway,
  waitForSeats,
  waitForServiceReady,
} from './support/stack.js';
import {
  bookUpToHold,
  call,
  createTraveller,
  searchTrips,
  seededDepartureDate,
  signIn,
  type Traveller,
} from './support/journey.js';

/**
 * AC-9 (§6.6): a QR whose seat was edited and regenerated, an altered share
 * link and an expired share link are each refused — at the endpoints a
 * conductor and a recipient actually use, not only in the signer.
 *
 * `ticket-signer.service.spec.ts` already proves the cryptography: a re-encoded
 * seat, a forged signature, a token aimed at another ticket, a token past its
 * expiry. What it cannot prove is that the endpoints are wired to it. A
 * verification route that forgot to call the verifier would pass every one of
 * those unit tests and wave a tampered ticket through.
 *
 * A real ticket is needed, so a booking is paid for the way
 * `notification-exactly-once` does it: a `payment_intent.succeeded` signed
 * with the secret read out of the payment container, which is what the Stripe
 * CLI delivers.
 */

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
let conductorToken: string;
let ticketId = '';
let qrPayload = '';

let webhookSecret = '';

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
    throw new Error('payment has no STRIPE_WEBHOOK_SECRET; set it in .env');
  }
  return webhookSecret;
}

function deliverSucceeded(intentId: string, amountPiastres: number): void {
  const body = JSON.stringify({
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
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', signingSecret())
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');

  compose(
    'exec',
    '-T',
    '-e',
    `WEBHOOK_BODY=${body}`,
    '-e',
    `WEBHOOK_SIG=t=${timestamp},v1=${digest}`,
    'payment',
    'node',
    '-e',
    DELIVER_WEBHOOK,
  );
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

/** Rewrites one base64url JSON segment of a `header.payload.signature` token. */
function tamperPayload(
  token: string,
  change: (payload: Record<string, unknown>) => void,
): string {
  const [header, payload, signature] = token.split('.');
  const decoded = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  change(decoded);
  const reencoded = Buffer.from(JSON.stringify(decoded), 'utf8').toString(
    'base64url',
  );
  return `${header}.${reencoded}.${signature}`;
}

beforeAll(async () => {
  // A paid ticket is issued here and a share link is minted from it, so this
  // file starts from a clean platform rather than inheriting spent fixtures.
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
  await seedSearchE2e();

  traveller = await createTraveller();
  await waitForSeats(async () => {
    const found = await searchTrips(
      traveller.accessToken,
      seededDepartureDate(),
    );
    return found.body?.data?.trips;
  });

  conductorToken = await signIn(CONDUCTOR_SEED_EMAIL, CONDUCTOR_SEED_PASSWORD);

  // Pay for a booking so there is a real, signed ticket to attack.
  const held = await bookUpToHold(traveller);
  await call(`/bookings/${held.bookingReference}/terms-acceptance`, {
    method: 'POST',
    token: traveller.accessToken,
  });
  const started = await call(`/bookings/${held.bookingReference}/payment`, {
    method: 'POST',
    token: traveller.accessToken,
    body: JSON.stringify({}),
  });
  if (started.status >= 400) {
    throw new Error(
      `continueToPayment failed (${started.status} ${started.body?.error?.code}); ` +
        'a real Stripe test key and outbound network are required',
    );
  }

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

  deliverSucceeded(intentId, amountPiastres);

  await waitFor(
    'the booking to confirm and issue a ticket',
    async () => {
      const read = await call(`/bookings/${held.bookingReference}`, {
        token: traveller.accessToken,
      });
      if (read.body?.data?.state !== 'confirmed') return false;

      const paid = await call('/tickets/paid', {
        token: traveller.accessToken,
      });
      const mine = (paid.body?.data?.tickets ?? []).find(
        (ticket: { bookingReference?: string }) =>
          ticket.bookingReference === held.bookingReference,
      );
      if (!mine?.ticketId) return false;
      ticketId = mine.ticketId;
      return true;
    },
    180_000,
    1_000,
  );

  const qr = await call(`/tickets/${ticketId}/qr`, {
    token: traveller.accessToken,
  });
  qrPayload = qr.body?.data?.payload ?? '';
  expect(qrPayload, 'the ticket has no signed QR').toContain('.');
}, 1_800_000);

describe('AC-9: a genuine ticket still verifies', () => {
  it('accepts the real QR at the conductor check', async () => {
    const verified = await call('/ticket-verifications', {
      method: 'POST',
      token: conductorToken,
      body: JSON.stringify({ qr: qrPayload }),
    });

    expect(verified.status).toBe(200);
    expect(
      verified.body?.data?.valid,
      `the real QR was refused: ${JSON.stringify(verified.body)}`,
    ).toBe(true);
  });

  it('opens a share link the traveller just minted', async () => {
    const link = await call(`/tickets/${ticketId}/share-link`, {
      method: 'POST',
      token: traveller.accessToken,
    });
    expect(link.status).toBe(201);

    // No token: a share link is the only credential it needs (BR-39).
    const shared = await call(`/shared-tickets/${link.body.data.token}`);
    expect(shared.status).toBe(200);
  });
});

describe('AC-9: a tampered QR is refused (BR-38, D11)', () => {
  it('refuses a QR whose seat was edited and re-encoded', async () => {
    const edited = tamperPayload(qrPayload, (payload) => {
      payload.seatNumber = 'Z99';
      payload.coachNumber = '9';
    });

    expect(edited, 'the tamper changed nothing').not.toBe(qrPayload);

    const verified = await call('/ticket-verifications', {
      method: 'POST',
      token: conductorToken,
      body: JSON.stringify({ qr: edited }),
    });

    // Refused either by status or by verdict; never waved through as valid.
    const waved =
      verified.status === 200 && verified.body?.data?.valid === true;
    expect(waved, 'an edited seat verified as a genuine ticket').toBe(false);
  });

  it('refuses a QR signed by nobody', async () => {
    const [header, payload] = qrPayload.split('.');
    const forged = `${header}.${payload}.${Buffer.from(
      'not-a-signature',
    ).toString('base64url')}`;

    const verified = await call('/ticket-verifications', {
      method: 'POST',
      token: conductorToken,
      body: JSON.stringify({ qr: forged }),
    });

    const waved =
      verified.status === 200 && verified.body?.data?.valid === true;
    expect(waved, 'a forged signature verified').toBe(false);
  });

  it('is closed to a traveller, even with a genuine QR', async () => {
    const verified = await call('/ticket-verifications', {
      method: 'POST',
      token: traveller.accessToken,
      body: JSON.stringify({ qr: qrPayload }),
    });

    expect(verified.status).toBe(403);
  });
});

describe('AC-9: a tampered or expired share link is refused (BR-39)', () => {
  it('refuses an altered link', async () => {
    const link = await call(`/tickets/${ticketId}/share-link`, {
      method: 'POST',
      token: traveller.accessToken,
    });
    const altered = tamperPayload(link.body.data.token, (payload) => {
      payload.ticketId = randomUUID();
    });

    const shared = await call(`/shared-tickets/${altered}`);
    expect(shared.status).toBeGreaterThanOrEqual(400);
  });

  it('refuses a link whose claimed expiry was pushed out', async () => {
    const link = await call(`/tickets/${ticketId}/share-link`, {
      method: 'POST',
      token: traveller.accessToken,
    });

    // Moving the expiry is the attack an expired link invites: the holder
    // rewrites it and tries again. The signature covers it, so it fails.
    const extended = tamperPayload(link.body.data.token, (payload) => {
      payload.exp = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 3600;
    });

    const shared = await call(`/shared-tickets/${extended}`);
    expect(shared.status).toBeGreaterThanOrEqual(400);
  });

  /**
   * A link that expired on the clock cannot be produced here: the expiry is
   * the passenger's arrival, which is days out, and the private key that would
   * let us mint a short-lived one never leaves booking. The clock case is
   * covered where the key lives — `ticket-signer.service.spec.ts` ("stops
   * working once expired") and `tickets.service.spec.ts` ("answers an expired
   * link with not-found"). What is proven here is the endpoint half: the route
   * refuses what the verifier rejects, rather than reading the payload itself.
   */
  it('stops working once the ticket is cancelled', async () => {
    const link = await call(`/tickets/${ticketId}/share-link`, {
      method: 'POST',
      token: traveller.accessToken,
    });
    expect((await call(`/shared-tickets/${link.body.data.token}`)).status).toBe(
      200,
    );

    const preview = await call(`/tickets/${ticketId}/cancellation-preview`, {
      token: traveller.accessToken,
    });
    const cancelled = await call(`/tickets/${ticketId}/cancellation`, {
      method: 'POST',
      token: traveller.accessToken,
      headers: { 'idempotency-key': randomUUID() },
      body: JSON.stringify({ tier: preview.body?.data?.tier ?? 'FULL' }),
    });
    expect(
      cancelled.status,
      `cancelling failed: ${JSON.stringify(cancelled.body)}`,
    ).toBeLessThan(400);

    // The token is still perfectly signed; the ticket behind it is gone.
    await waitFor(
      'the share link to stop opening a cancelled ticket',
      async () =>
        (await call(`/shared-tickets/${link.body.data.token}`)).status >= 400,
      60_000,
      1_000,
    );
  }, 300_000);
});
