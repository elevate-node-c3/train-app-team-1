import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import {
  TICKET_CANCELLED_EVENT_TYPE,
  TICKET_CANCELLED_VERSION,
  type TicketCancelledEvent,
} from '@app/contracts';
import { TypeOrmOutboxRepository } from '@app/messaging';
import { PermanentEventError } from '@app/messaging/event-errors.js';

import { TicketCancelledConsumer } from '../../apps/payment/src/modules/charges/consumers/ticket-cancelled.consumer.js';
import { PaymentChargeEntity } from '../../apps/payment/src/modules/charges/entities/payment-charge.entity.js';
import { RefundAttemptEntity } from '../../apps/payment/src/modules/charges/entities/refund-attempt.entity.js';
import { RefundEntity } from '../../apps/payment/src/modules/charges/entities/refund.entity.js';
import { PaymentChargeRepository } from '../../apps/payment/src/modules/charges/repositories/payment-charge.repository.js';
import { RefundAttemptRepository } from '../../apps/payment/src/modules/charges/repositories/refund-attempt.repository.js';
import { RefundRepository } from '../../apps/payment/src/modules/charges/repositories/refund.repository.js';
import { RefundService } from '../../apps/payment/src/modules/charges/services/refund.service.js';
import {
  closePaymentDataSource,
  paymentDataSource,
  truncatePayment,
} from './support/payment-database.js';

const BOOKING = randomUUID();
const TICKET_ID = randomUUID();

let ds: DataSource;
let repository: PaymentChargeRepository;
let consumer: TicketCancelledConsumer;

async function seedCharge(props: {
  bookingReference: string;
  amountPiastres: number;
  status?: string;
}): Promise<string> {
  const id = randomUUID();
  await ds.query(
    `INSERT INTO payment_charge
       (id, booking_reference, idempotency_key, amount_piastres, currency, status)
     VALUES ($1, $2, $3, $4, 'EGP', $5)`,
    [
      id,
      props.bookingReference,
      `seed:${id}`,
      props.amountPiastres,
      props.status ?? 'succeeded',
    ],
  );
  return id;
}

async function chargeRow(id: string): Promise<{
  status: string;
  refund_amount_piastres: number | null;
}> {
  const [row] = await ds.query(
    `SELECT status, refund_amount_piastres FROM payment_charge WHERE id = $1`,
    [id],
  );
  return row as {
    status: string;
    refund_amount_piastres: number | null;
  };
}

function ticketCancelled(props: {
  bookingReference: string;
  paymentReference: string;
  ticketId?: string;
  refundPiastres?: number;
}): TicketCancelledEvent {
  return {
    id: randomUUID(),
    type: TICKET_CANCELLED_EVENT_TYPE,
    version: TICKET_CANCELLED_VERSION,
    occurredAt: new Date().toISOString(),
    correlationId: 'corr-1',
    producer: 'booking',
    payload: {
      ticketId: props.ticketId ?? TICKET_ID,
      bookingReference: props.bookingReference,
      passengerRef: randomUUID(),
      tripId: randomUUID(),
      coachNumber: 3,
      seatNumber: '12A',
      accountId: randomUUID(),
      refundPiastres: props.refundPiastres ?? 7750,
      paymentReference: props.paymentReference,
    },
  };
}

beforeEach(async () => {
  ds = await paymentDataSource();
  await truncatePayment(ds);
  repository = new PaymentChargeRepository(ds.getRepository(PaymentChargeEntity));
  const initializer = new DataSourceInitializer(ds);
  const refundService = new RefundService(
    new RefundRepository(ds.getRepository(RefundEntity)),
    new RefundAttemptRepository(ds.getRepository(RefundAttemptEntity)),
    repository,
    new TypeOrmUnitOfWork(initializer),
    new TypeOrmOutboxRepository(initializer),
  );
  consumer = new TicketCancelledConsumer(repository, refundService);
});

afterAll(async () => {
  await closePaymentDataSource();
});

describe('TicketCancelledConsumer (real PostgreSQL)', () => {
  it("records the ticket's fare share as one queued refund", async () => {
    const paymentReference = await seedCharge({
      bookingReference: BOOKING,
      amountPiastres: 20000,
    });

    const result = await consumer.handle(
      ticketCancelled({ bookingReference: BOOKING, paymentReference }),
      1,
    );

    expect(result).toEqual({ status: 'handled' });
    const [refund] = await ds.query(
      `SELECT id, charge_id, status, amount_piastres, request_key, scope,
              ticket_id
         FROM refund WHERE request_key = $1`,
      [`ticket:${TICKET_ID}:refund`],
    );
    expect(refund).toMatchObject({
      charge_id: paymentReference,
      status: 'pending',
      amount_piastres: 7750,
      request_key: `ticket:${TICKET_ID}:refund`,
      scope: 'ticket',
      ticket_id: TICKET_ID,
    });
    const [attempt] = await ds.query(
      `SELECT status, attempt_number, stripe_idempotency_key
         FROM refund_attempt WHERE refund_id = $1`,
      [refund.id],
    );
    expect(attempt).toEqual({
      status: 'queued',
      attempt_number: 1,
      stripe_idempotency_key: `ticket:${TICKET_ID}:refund:1`,
    });
    // The money moves on the Stripe webhook, not on event intake.
    expect(await chargeRow(paymentReference)).toMatchObject({
      status: 'succeeded',
      refund_amount_piastres: null,
    });
  });

  it('is idempotent: the same event delivered twice records one refund', async () => {
    const paymentReference = await seedCharge({
      bookingReference: BOOKING,
      amountPiastres: 20000,
    });
    const envelope = ticketCancelled({
      bookingReference: BOOKING,
      paymentReference,
    });

    expect(await consumer.handle(envelope, 1)).toEqual({ status: 'handled' });
    expect(await consumer.handle(envelope, 2)).toEqual({ status: 'handled' });

    const [counts] = await ds.query(
      `SELECT (SELECT count(*)::int FROM refund) AS refunds,
              (SELECT count(*)::int FROM refund_attempt) AS attempts`,
    );
    expect(counts).toEqual({ refunds: 1, attempts: 1 });
    expect(await chargeRow(paymentReference)).toMatchObject({
      status: 'succeeded',
      refund_amount_piastres: null,
    });
  });

  it('skips an unknown charge rather than retrying it', async () => {
    const result = await consumer.handle(
      ticketCancelled({
        bookingReference: randomUUID(),
        paymentReference: randomUUID(),
      }),
      1,
    );
    expect(result).toEqual({ status: 'skipped', skipReason: 'unknown_charge' });
  });

  it('skips a charge that is not refundable', async () => {
    const paymentReference = await seedCharge({
      bookingReference: BOOKING,
      amountPiastres: 20000,
      status: 'started',
    });

    const result = await consumer.handle(
      ticketCancelled({ bookingReference: BOOKING, paymentReference }),
      1,
    );

    expect(result).toEqual({ status: 'skipped', skipReason: 'not_refundable' });
    const [refunds] = await ds.query(
      `SELECT count(*)::int AS n FROM refund`,
    );
    expect(refunds.n).toBe(0);
    expect((await chargeRow(paymentReference)).status).toBe('started');
  });

  it('rejects a malformed payload with a permanent error', async () => {
    const envelope = ticketCancelled({
      bookingReference: BOOKING,
      paymentReference: randomUUID(),
    });
    envelope.payload = { ...envelope.payload, passengerRef: '' };

    try {
      await consumer.handle(envelope, 1);
      expect.unreachable('a malformed payload must not be handled');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(PermanentEventError);
      expect(error).toMatchObject({ reason: 'invalid-payload' });
    }
  });
});
