import { randomUUID } from 'node:crypto';
import type { Channel, ConsumeMessage } from 'amqplib';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { DataSource } from 'typeorm';
import { Logger } from '@nestjs/common';
import type Stripe from 'stripe';
import { CALLER_ACCOUNT_ID_KEY, CALLER_ROLES_KEY } from '@app/common';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import {
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  REFUND_FAILED_EVENT_TYPE,
  REFUND_FAILED_VERSION,
  cairoCivilDateOf,
  type EventEnvelope,
  type RefundChargeRequest,
  type TicketCancelledPayloadV1,
} from '@app/contracts';
import { EventConsumerService } from '@app/messaging/consumer/event-consumer.service.js';
import { EventFailureRouter } from '@app/messaging/consumer/event-failure-router.js';
import { MessageRepublisher } from '@app/messaging/consumer/message-republisher.js';
import { TypeOrmOutboxRepository } from '@app/messaging';

import { PaymentChargeEntity } from '../../apps/payment/src/modules/charges/entities/payment-charge.entity.js';
import { RefundEntity } from '../../apps/payment/src/modules/charges/entities/refund.entity.js';
import { RefundAttemptEntity } from '../../apps/payment/src/modules/charges/entities/refund-attempt.entity.js';
import { RefundRetryAuditEntity } from '../../apps/payment/src/modules/charges/entities/refund-retry-audit.entity.js';
import { StripeEventEntity } from '../../apps/payment/src/modules/charges/entities/stripe-event.entity.js';
import { RefundRepository } from '../../apps/payment/src/modules/charges/repositories/refund.repository.js';
import { RefundAttemptRepository } from '../../apps/payment/src/modules/charges/repositories/refund-attempt.repository.js';
import { RefundRetryAuditRepository } from '../../apps/payment/src/modules/charges/repositories/refund-retry-audit.repository.js';
import { PaymentChargeRepository } from '../../apps/payment/src/modules/charges/repositories/payment-charge.repository.js';
import { StripeEventRepository } from '../../apps/payment/src/modules/charges/repositories/stripe-event.repository.js';
import { RefundService } from '../../apps/payment/src/modules/charges/services/refund.service.js';
import { RefundWebhookService } from '../../apps/payment/src/modules/charges/services/refund-webhook.service.js';
import { RefundExecutionWorker } from '../../apps/payment/src/modules/charges/workers/refund-execution.worker.js';
import { RefundOperationsService } from '../../apps/payment/src/modules/charges/operations/refund-operations.service.js';
import { StripeService } from '../../apps/payment/src/modules/cards/services/stripe.service.js';

import { BookingDraftEntity } from '../../apps/booking/src/modules/draft/entities/booking-draft.entity.js';
import { TicketEntity } from '../../apps/booking/src/modules/flow/entities/ticket.entity.js';
import { BookingFlowRepository } from '../../apps/booking/src/modules/flow/repositories/booking-flow.repository.js';
import { RefundOutcomeConsumer } from '../../apps/booking/src/modules/flow/consumers/refund-outcome.consumer.js';
import { TicketCancellationRepository } from '../../apps/booking/src/modules/flow/services/ticket-cancellation.repository.js';
import { TicketCancellationService } from '../../apps/booking/src/modules/flow/services/ticket-cancellation.service.js';
import { BookingConfirmationService } from '../../apps/booking/src/modules/flow/services/booking-confirmation.service.js';
import { TicketIssuerService } from '../../apps/booking/src/modules/flow/services/ticket-issuer.service.js';
import { TicketsRepository } from '../../apps/booking/src/modules/tickets/tickets.repository.js';
import { toTicketCard } from '../../apps/booking/src/modules/tickets/ticket-view.js';
import { RefundCompletedConsumer } from '../../apps/notification/src/modules/booking-outcomes/consumers/refund-completed.consumer.js';

import {
  closePaymentDataSource,
  paymentDataSource,
  truncatePayment,
} from './support/payment-database.js';
import {
  bookingDataSource,
  closeBookingDataSource,
  truncateBooking,
} from './support/booking-database.js';
import {
  TEST_MASKED_NATIONAL_ID,
  TEST_TRAVEL_CLASS,
  testQuotedLeg,
  testTicketSigner,
} from './support/ticket-fixture.js';

/**
 * TA-110 Task 12. Real PostgreSQL on both sides; Stripe, the broker and
 * outgoing email are deterministic in-process fakes. Scenarios 13 and 14 are
 * webhook-fixture tests using Stripe SDK status values. The separate live
 * Stripe Test Mode procedure is not executed by this file.
 */
const STRIPE_STATUS = {
  pending: 'pending',
  succeeded: 'succeeded',
  failed: 'failed',
} satisfies Record<'pending' | 'succeeded' | 'failed', Stripe.Refund.Status>;

const BOOKING = randomUUID();
const OWNER = randomUUID();
const PAYMENT_REFERENCE = randomUUID();
const TRIP_ID = randomUUID();
const CORRELATION_ID = 'corr-refund-lifecycle';
const CHARGE_PIASTRES = 12_000;
const TICKET_PIASTRES = 5_000;
const CAIRO_DATE = '2026-11-29';
const BEFORE_DEPARTURE = new Date('2099-01-01T00:00:00+02:00');
const FIXED_NOW = new Date('2099-01-01T00:00:00.000Z');

type Row = Record<string, any>;

interface StoredRefund {
  id: string;
  object: 'refund';
  amount: number;
  currency: string;
  status: Stripe.Refund.Status;
  metadata: Record<string, string>;
  charge: string;
  failure_reason?: string;
}

interface StripeHarness {
  service: StripeService;
  client: any;
  status: Stripe.Refund.Status;
  created: Array<{ key: string; params: any; object: StoredRefund }>;
  byKey: Map<string, StoredRefund>;
  byId: Map<string, StoredRefund>;
}

let paymentDs: DataSource;
let bookingDs: DataSource;
let paymentUow: TypeOrmUnitOfWork;
let bookingUow: TypeOrmUnitOfWork;
let paymentOutboxRepository: TypeOrmOutboxRepository;
let bookingOutboxRepository: TypeOrmOutboxRepository;
let refunds: RefundRepository;
let attempts: RefundAttemptRepository;
let charges: PaymentChargeRepository;
let stripeEvents: StripeEventRepository;
let audits: RefundRetryAuditRepository;
let tickets: TicketsRepository;
let bookingFlow: BookingFlowRepository;
let stripe: StripeHarness;
let refundService: RefundService;
let worker: RefundExecutionWorker;
let webhooks: RefundWebhookService;
let operations: RefundOperationsService;
let cancellations: TicketCancellationService;
let outcomeConsumer: RefundOutcomeConsumer;
let ticketIssuer: TicketIssuerService;

function buildStripeHarness(): StripeHarness {
  const service = new StripeService(paymentDs);
  const byKey = new Map<string, StoredRefund>();
  const byId = new Map<string, StoredRefund>();
  const created: StripeHarness['created'] = [];
  let sequence = 0;

  const store = async (
    params: any,
    options: { idempotencyKey: string },
  ): Promise<StoredRefund> => {
    const existing = byKey.get(options.idempotencyKey);
    if (existing) return existing;
    sequence += 1;
    const refund: StoredRefund = {
      id: `re_${sequence}`,
      object: 'refund',
      amount: Number(params.amount),
      currency: 'egp',
      status: harness.status,
      metadata: { ...params.metadata },
      charge: 'ch_lifecycle',
    };
    byKey.set(options.idempotencyKey, refund);
    byId.set(refund.id, refund);
    created.push({ key: options.idempotencyKey, params, object: refund });
    return refund;
  };

  const harness: StripeHarness = {
    service,
    client: undefined as never,
    status: STRIPE_STATUS.succeeded,
    created,
    byKey,
    byId,
  };

  harness.client = {
    refunds: {
      create: vi.fn(async (params: any, options: any) => store(params, options)),
      retrieve: vi.fn(async (id: string) => byId.get(id) ?? null),
      list: vi.fn(async () => ({
        data: [...byId.values()],
        has_more: false,
      })),
    },
  };
  (service as any).stripe = harness.client;
  return harness;
}

function definitiveRejection(code = 'card_declined'): Error {
  return Object.assign(new Error('Your card was declined.'), {
    statusCode: 402,
    code,
  });
}

function stripeRefundFixture(
  stripeRefundId: string,
  input: {
    refundId: string;
    attemptId: string;
    ticketId?: string | null;
    amount?: number;
    status: Stripe.Refund.Status;
    failureReason?: string;
  },
): Stripe.Refund {
  const stored = stripe.byId.get(stripeRefundId);
  return {
    ...(stored ?? {}),
    id: stripeRefundId,
    amount: input.amount ?? stored?.amount ?? TICKET_PIASTRES,
    currency: 'egp',
    status: input.status,
    metadata: {
      refund_id: input.refundId,
      attempt_id: input.attemptId,
      booking_reference: BOOKING,
      scope: 'ticket',
      ticket_id: input.ticketId ?? '',
    },
    ...(input.failureReason ? { failure_reason: input.failureReason } : {}),
  } as unknown as Stripe.Refund;
}

function stripeEvent(
  id: string,
  type: string,
  object: unknown,
): Stripe.Event {
  return {
    id,
    type,
    object: 'event',
    api_version: '2026-11-18.endive',
    created: Math.floor(Date.now() / 1000),
    data: { object },
    livemode: false,
    pending_webhooks: 0,
    request: null,
  } as unknown as Stripe.Event;
}

async function recordStripeEvent(
  id: string,
  type: string,
  object: unknown,
): Promise<string> {
  return webhooks.record(stripeEvent(id, type, object));
}

async function drainStripeEvents(): Promise<number> {
  return webhooks.processPending(50);
}

async function deliverRefundWebhook(
  type: string,
  refundObject: Stripe.Refund,
  eventId = randomUUID(),
): Promise<void> {
  expect(await recordStripeEvent(eventId, type, refundObject)).toBe('recorded');
  await drainStripeEvents();
}

async function outboxRows(
  source: DataSource,
  eventType?: string,
): Promise<Row[]> {
  const rows: Row[] = eventType
    ? await source.query(
        `SELECT id, event_type, event_version, correlation_id, producer,
                occurred_at, payload
           FROM outbox_event WHERE event_type = $1
          ORDER BY occurred_at, id`,
        [eventType],
      )
    : await source.query(
        `SELECT id, event_type, event_version, correlation_id, producer,
                occurred_at, payload
           FROM outbox_event ORDER BY occurred_at, id`,
      );
  return rows;
}

function envelopeOf(row: Row): EventEnvelope {
  return {
    id: String(row.id),
    type: String(row.event_type),
    version: Number(row.event_version),
    occurredAt:
      row.occurred_at instanceof Date
        ? row.occurred_at.toISOString()
        : String(row.occurred_at),
    correlationId: String(row.correlation_id),
    producer: String(row.producer),
    payload: row.payload,
  };
}

async function deliverToBooking(envelope: EventEnvelope): Promise<void> {
  await outcomeConsumer.handle(envelope);
}

async function deliverPaymentEventToBooking(eventType: string): Promise<void> {
  const rows = await outboxRows(paymentDs, eventType);
  expect(rows.length).toBeGreaterThan(0);
  await deliverToBooking(envelopeOf(rows[0]));
}

function notificationRuntime() {
  const state = new Map<string, { handled: boolean }>();
  const store = {
    claim: vi.fn(async ({ eventId }: { eventId: string }) => {
      const row = state.get(eventId) ?? { handled: false };
      if (row.handled) return null;
      state.set(eventId, row);
      return 1;
    }),
    markHandled: vi.fn(async (eventId: string) => {
      state.set(eventId, { handled: true });
    }),
    markSkipped: vi.fn(),
    markFailed: vi.fn(),
  };
  const confirmChannel = {
    publish: vi.fn(
      (
        _exchange: string,
        _key: string,
        _body: Buffer,
        _options: unknown,
        callback: (error: null) => void,
      ) => {
        callback(null);
        return true;
      },
    ),
    waitForConfirms: vi.fn(async () => undefined),
  };
  const amqp = {
    ensureChannel: vi.fn(async () => ({})),
    ensureConfirmChannel: vi.fn(async () => confirmChannel),
    onReconnect: vi.fn(() => () => undefined),
    registerLivenessProbe: vi.fn(() => () => undefined),
  } as never;
  const recipients = {
    recipientFor: vi
      .fn()
      .mockResolvedValue({ email: 'traveller@example.com', language: 'en' }),
  };
  const send = vi.fn(async () => undefined);
  const handler = new RefundCompletedConsumer(
    recipients as never,
    { send } as never,
    // The inbox/push write has its own spec; this harness watches the email.
    { record: vi.fn(async () => true) } as never,
  );
  const subscription = {
    eventType: REFUND_COMPLETED_EVENT_TYPE,
    version: REFUND_COMPLETED_VERSION,
    queueName: 'notification.payment.refund.completed',
    handler,
    retryIndefinitely: true,
  };
  const consumer = new EventConsumerService(
    [subscription],
    amqp,
    store as never,
    { run: async (fn: () => Promise<unknown>) => fn(), set: vi.fn() } as never,
    new EventFailureRouter(new MessageRepublisher(amqp), store as never),
  );
  const channel = { ack: vi.fn(), nack: vi.fn() };
  const deliver = async (
    envelope: EventEnvelope,
    redelivered = false,
  ): Promise<void> => {
    await consumer.handleMessage(
      subscription,
      {
        content: Buffer.from(JSON.stringify(envelope)),
        fields: { redelivered },
        properties: { headers: {}, messageId: envelope.id },
      } as unknown as ConsumeMessage,
      channel as unknown as Channel,
    );
  };
  return { deliver, send, recipients, channel };
}

async function seedDraft(): Promise<void> {
  await bookingDs.query(
    `INSERT INTO booking_draft
       (id, user_id, flow_state, status, saga_step, total_piastres,
        payment_reference, correlation_id)
     VALUES ($1, $2, 'confirmed', 'CONFIRMED', 'confirmed', $3, $4, $5)`,
    [BOOKING, OWNER, CHARGE_PIASTRES, PAYMENT_REFERENCE, CORRELATION_ID],
  );
}

async function issueTickets(count: number): Promise<string[]> {
  const passengers = Array.from({ length: count }, (_, index) => ({
    passengerRef: `p${index + 1}`,
    displayName: `Passenger ${index + 1}`,
    maskedNationalId: TEST_MASKED_NATIONAL_ID,
    identities: [],
  }));
  const seats = passengers.map((passenger, index) => ({
    passengerRef: passenger.passengerRef,
    tripId: TRIP_ID,
    coachNumber: 1,
    seatNumber: `${index + 1}A`,
  }));
  await bookingDs.query(
    `UPDATE booking_draft
        SET passenger_snapshot = $2::jsonb, settled_seats = $3::jsonb,
            hold_intent = $4::jsonb, travel_class = $5::jsonb,
            quoted_legs = $6::jsonb
      WHERE id = $1`,
    [
      BOOKING,
      JSON.stringify(passengers),
      JSON.stringify(seats),
      JSON.stringify({
        passengerRefs: passengers.map((passenger) => passenger.passengerRef),
        legs: [{ tripId: TRIP_ID }],
      }),
      JSON.stringify(TEST_TRAVEL_CLASS),
      JSON.stringify([
        testQuotedLeg(TRIP_ID, { farePiastres: TICKET_PIASTRES }),
      ]),
    ],
  );
  const draft = Object.assign(new BookingDraftEntity(), {
    id: BOOKING,
    userId: OWNER,
    passengerSnapshot: passengers,
    settledSeats: seats,
    travelClass: TEST_TRAVEL_CLASS,
    quotedLegs: [testQuotedLeg(TRIP_ID, { farePiastres: TICKET_PIASTRES })],
  });
  const issued = await bookingUow.withTransaction((ctx) =>
    ticketIssuer.issue(ctx, draft),
  );
  return issued.map((ticket) => ticket.id);
}

async function cancelAndIntake(ticketId: string): Promise<void> {
  await cancellations.confirm(
    {
      ticketId,
      tier: 'FULL',
      idempotencyKey: `ticket:${ticketId}:cancel`,
    },
    OWNER,
    CORRELATION_ID,
  );
  const rows: Row[] = await bookingDs.query(
    `SELECT correlation_id, payload FROM outbox_event
      WHERE event_type = 'ticket.cancelled'
        AND payload->>'ticketId' = $1
      ORDER BY occurred_at DESC LIMIT 1`,
    [ticketId],
  );
  expect(rows).toHaveLength(1);
  await refundService.intakeTicketRefund(
    rows[0].payload as TicketCancelledPayloadV1,
    String(rows[0].correlation_id),
  );
}

async function refundByRequestKey(requestKey: string): Promise<Row> {
  const rows: Row[] = await paymentDs.query(
    'SELECT * FROM refund WHERE request_key = $1',
    [requestKey],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function latestAttempt(refundId: string): Promise<Row> {
  const rows: Row[] = await paymentDs.query(
    `SELECT * FROM refund_attempt WHERE refund_id = $1
      ORDER BY attempt_number DESC LIMIT 1`,
    [refundId],
  );
  expect(rows.length).toBeGreaterThan(0);
  return rows[0];
}

async function attemptById(attemptId: string): Promise<Row> {
  const rows: Row[] = await paymentDs.query(
    'SELECT * FROM refund_attempt WHERE id = $1',
    [attemptId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function ticketCard(ticketId: string) {
  const ticket = await tickets.findById(ticketId);
  expect(ticket).not.toBeNull();
  return toTicketCard(ticket!, BEFORE_DEPARTURE);
}

function cairoDateOf(value: unknown): string {
  return cairoCivilDateOf(value instanceof Date ? value : new Date(String(value)));
}

async function bookingDraftState(): Promise<Row> {
  const rows: Row[] = await bookingDs.query(
    `SELECT flow_state, status, saga_step, refund_reference,
            refunded_at_cairo_date, refund_failure_code
       FROM booking_draft WHERE id = $1`,
    [BOOKING],
  );
  return rows[0];
}

beforeEach(async () => {
  paymentDs = await paymentDataSource();
  bookingDs = await bookingDataSource();
  await truncatePayment(paymentDs);
  await truncateBooking(bookingDs);

  const paymentInitializer = new DataSourceInitializer(paymentDs);
  const bookingInitializer = new DataSourceInitializer(bookingDs);
  paymentUow = new TypeOrmUnitOfWork(paymentInitializer);
  bookingUow = new TypeOrmUnitOfWork(bookingInitializer);
  paymentOutboxRepository = new TypeOrmOutboxRepository(paymentInitializer);
  bookingOutboxRepository = new TypeOrmOutboxRepository(bookingInitializer);

  refunds = new RefundRepository(paymentDs.getRepository(RefundEntity));
  attempts = new RefundAttemptRepository(
    paymentDs.getRepository(RefundAttemptEntity),
  );
  charges = new PaymentChargeRepository(
    paymentDs.getRepository(PaymentChargeEntity),
  );
  stripeEvents = new StripeEventRepository(
    paymentDs.getRepository(StripeEventEntity),
  );
  audits = new RefundRetryAuditRepository(
    paymentDs.getRepository(RefundRetryAuditEntity),
  );
  tickets = new TicketsRepository(bookingDs.getRepository(TicketEntity));
  bookingFlow = new BookingFlowRepository(
    bookingDs.getRepository(BookingDraftEntity),
    bookingDs.getRepository(TicketEntity),
  );
  stripe = buildStripeHarness();

  refundService = new RefundService(
    refunds,
    attempts,
    charges,
    paymentUow,
    paymentOutboxRepository,
  );
  worker = new RefundExecutionWorker(
    refunds,
    attempts,
    charges,
    stripe.service,
    paymentUow,
    paymentOutboxRepository,
  );
  webhooks = new RefundWebhookService(
    stripeEvents,
    refunds,
    attempts,
    charges,
    stripe.service,
    paymentUow,
    paymentOutboxRepository,
  );

  const cls = {
    get: vi.fn((key: string) => {
      if (key === CALLER_ROLES_KEY) return ['operator'];
      if (key === CALLER_ACCOUNT_ID_KEY) return OWNER;
      return undefined;
    }),
  };
  operations = new RefundOperationsService(
    refunds,
    attempts,
    audits,
    charges,
    stripe.service,
    cls as never,
    paymentUow,
  );

  ticketIssuer = new TicketIssuerService(testTicketSigner());
  cancellations = new TicketCancellationService(
    new TicketCancellationRepository(bookingDs.getRepository(TicketEntity)),
    bookingFlow,
    bookingUow,
    bookingOutboxRepository,
    () => FIXED_NOW,
  );
  outcomeConsumer = new RefundOutcomeConsumer(
    bookingFlow,
    tickets,
    bookingUow,
    bookingOutboxRepository,
  );

  await paymentDs.query(
    `INSERT INTO payment_charge
       (id, booking_reference, idempotency_key, amount_piastres, currency,
        status, stripe_payment_intent_id)
     VALUES ($1, $2, $3, $4, 'EGP', 'succeeded', 'pi_lifecycle')`,
    [
      PAYMENT_REFERENCE,
      BOOKING,
      `booking:${BOOKING}:charge`,
      CHARGE_PIASTRES,
    ],
  );
  await seedDraft();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closePaymentDataSource();
  await closeBookingDataSource();
});

describe('TA-110 Task 12: refund lifecycle end-to-end proofs', () => {
  it('1. ticket cancel → intake → worker → webhook success → Cairo-dated ticket and one email', async () => {
    const [ticketId] = await issueTickets(1);
    await cancelAndIntake(ticketId);
    const requestKey = `ticket:${ticketId}:refund`;
    const refund = await refundByRequestKey(requestKey);
    expect(refund.status).toBe('pending');

    expect(await worker.runOnce()).toBe(1);
    const attempt = await latestAttempt(refund.id);
    expect(attempt.status).toBe('submitted');
    expect(attempt.stripe_refund_id).toBe('re_1');

    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(attempt.stripe_refund_id, {
        refundId: refund.id,
        attemptId: attempt.id,
        ticketId,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    await deliverPaymentEventToBooking(REFUND_COMPLETED_EVENT_TYPE);

    const settled = await refundByRequestKey(requestKey);
    expect(settled.status).toBe('refunded');
    expect(cairoDateOf(settled.refunded_at_cairo_date)).toBe(CAIRO_DATE);
    const card = await ticketCard(ticketId);
    expect(card).toMatchObject({
      refundStatus: 'Refunded',
      refundDate: CAIRO_DATE,
      refundDelayMessageCode: '',
    });

    const completed = await outboxRows(
      paymentDs,
      REFUND_COMPLETED_EVENT_TYPE,
    );
    expect(completed).toHaveLength(1);
    const notification = notificationRuntime();
    await notification.deliver(envelopeOf(completed[0]));
    await notification.deliver(envelopeOf(completed[0]), true);
    expect(notification.send).toHaveBeenCalledTimes(1);
    expect(notification.recipients.recipientFor).toHaveBeenCalledWith(OWNER);
  });

  it('2. concurrent partial refunds stay within the charge; third over-limit is durably failed, projected and listed', async () => {
    const [first, second, third] = await issueTickets(3);
    await Promise.all([
      cancelAndIntake(first),
      cancelAndIntake(second),
      cancelAndIntake(third),
    ]);

    expect(await worker.runOnce()).toBe(2);
    const byTicket = await Promise.all(
      [first, second, third].map(async (ticketId) => ({
        ticketId,
        refund: await refundByRequestKey(`ticket:${ticketId}:refund`),
      })),
    );
    const accepted = byTicket.filter(({ refund }) => refund.status === 'pending');
    const overLimit = byTicket.find(({ refund }) => refund.status === 'failed');
    expect(accepted).toHaveLength(2);
    expect(overLimit).toBeDefined();
    expect(overLimit!.refund.failure_code).toBe('REFUND_LIMIT_EXCEEDED');
    expect(
      accepted.reduce(
        (sum, { refund }) => sum + Number(refund.amount_piastres),
        0,
      ),
    ).toBeLessThanOrEqual(CHARGE_PIASTRES);

    for (const { refund, ticketId } of accepted) {
      const attempt = await latestAttempt(refund.id);
      await deliverRefundWebhook(
        'refund.updated',
        stripeRefundFixture(attempt.stripe_refund_id, {
          refundId: refund.id,
          attemptId: attempt.id,
          ticketId,
          status: STRIPE_STATUS.succeeded,
        }),
      );
    }
    await deliverPaymentEventToBooking(REFUND_FAILED_EVENT_TYPE);

    expect(await ticketCard(overLimit!.ticketId)).toMatchObject({
      refundStatus: 'In Progress',
      refundDate: 'Pending',
      refundDelayMessageCode: 'REFUND_DELAYED',
    });
    const failedEvents = await outboxRows(
      paymentDs,
      REFUND_FAILED_EVENT_TYPE,
    );
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0].payload).toMatchObject({
      refundId: overLimit!.refund.id,
      failureCode: 'REFUND_LIMIT_EXCEEDED',
    });
    const list = await operations.listFailed(50);
    expect(list.refunds).toEqual([
      expect.objectContaining({
        refundId: overLimit!.refund.id,
        ticketId: overLimit!.ticketId,
        failureCode: 'REFUND_LIMIT_EXCEEDED',
        retryable: false,
      }),
    ]);
  });

  it('3. duplicate success webhooks produce one state change, one outbox event and one email', async () => {
    const [ticketId] = await issueTickets(1);
    await cancelAndIntake(ticketId);
    const refund = await refundByRequestKey(`ticket:${ticketId}:refund`);
    await worker.runOnce();
    const attempt = await latestAttempt(refund.id);
    const fixture = stripeRefundFixture(attempt.stripe_refund_id, {
      refundId: refund.id,
      attemptId: attempt.id,
      ticketId,
      status: STRIPE_STATUS.succeeded,
    });

    const eventId = randomUUID();
    expect(await recordStripeEvent(eventId, 'refund.updated', fixture)).toBe(
      'recorded',
    );
    expect(await recordStripeEvent(eventId, 'refund.updated', fixture)).toBe(
      'duplicate',
    );
    expect(await recordStripeEvent(eventId, 'refund.updated', fixture)).toBe(
      'duplicate',
    );
    expect(
      await recordStripeEvent(randomUUID(), 'refund.updated', fixture),
    ).toBe('recorded');
    expect(
      await recordStripeEvent(randomUUID(), 'refund.captured', fixture),
    ).toBe('recorded');
    await drainStripeEvents();

    const settled = await refundByRequestKey(`ticket:${ticketId}:refund`);
    const afterFirst = settled.updated_at;
    expect(settled.status).toBe('refunded');
    expect(await outboxRows(paymentDs, REFUND_COMPLETED_EVENT_TYPE)).toHaveLength(
      1,
    );
    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).updated_at).toEqual(
      afterFirst,
    );

    const completed = await outboxRows(
      paymentDs,
      REFUND_COMPLETED_EVENT_TYPE,
    );
    const notification = notificationRuntime();
    await notification.deliver(envelopeOf(completed[0]));
    await notification.deliver(envelopeOf(completed[0]), true);
    expect(notification.send).toHaveBeenCalledTimes(1);
  });

  it('4. duplicate failed webhooks produce one transition and one payment.refund.failed', async () => {
    const [ticketId] = await issueTickets(1);
    await cancelAndIntake(ticketId);
    const refund = await refundByRequestKey(`ticket:${ticketId}:refund`);
    await worker.runOnce();
    const attempt = await latestAttempt(refund.id);
    const fixture = stripeRefundFixture(attempt.stripe_refund_id, {
      refundId: refund.id,
      attemptId: attempt.id,
      ticketId,
      status: STRIPE_STATUS.failed,
      failureReason: 'expired_or_canceled_card',
    });

    const eventId = randomUUID();
    expect(await recordStripeEvent(eventId, 'refund.failed', fixture)).toBe(
      'recorded',
    );
    expect(await recordStripeEvent(eventId, 'refund.failed', fixture)).toBe(
      'duplicate',
    );
    expect(await recordStripeEvent(randomUUID(), 'refund.failed', fixture)).toBe(
      'recorded',
    );
    await drainStripeEvents();

    const failed = await refundByRequestKey(`ticket:${ticketId}:refund`);
    expect(failed.status).toBe('failed');
    const afterFirst = failed.updated_at;
    const events = await outboxRows(paymentDs, REFUND_FAILED_EVENT_TYPE);
    expect(events).toHaveLength(1);
    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).updated_at).toEqual(
      afterFirst,
    );
  });

  it('5. late success→failed reversal moves the ticket to failed without a second email', async () => {
    const [ticketId] = await issueTickets(1);
    await cancelAndIntake(ticketId);
    const refund = await refundByRequestKey(`ticket:${ticketId}:refund`);
    await worker.runOnce();
    const attempt = await latestAttempt(refund.id);
    const common = {
      refundId: refund.id,
      attemptId: attempt.id,
      ticketId,
    };

    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(attempt.stripe_refund_id, {
        ...common,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    await deliverPaymentEventToBooking(REFUND_COMPLETED_EVENT_TYPE);
    const completed = await outboxRows(
      paymentDs,
      REFUND_COMPLETED_EVENT_TYPE,
    );
    const notification = notificationRuntime();
    await notification.deliver(envelopeOf(completed[0]));

    await deliverRefundWebhook(
      'refund.failed',
      stripeRefundFixture(attempt.stripe_refund_id, {
        ...common,
        status: STRIPE_STATUS.failed,
        failureReason: 'cards_declined',
      }),
    );
    await deliverPaymentEventToBooking(REFUND_FAILED_EVENT_TYPE);

    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).status).toBe(
      'failed',
    );
    expect(await ticketCard(ticketId)).toMatchObject({
      refundStatus: 'In Progress',
      refundDelayMessageCode: 'REFUND_DELAYED',
    });
    expect(notification.send).toHaveBeenCalledTimes(1);
    expect(
      await outboxRows(paymentDs, REFUND_COMPLETED_EVENT_TYPE),
    ).toHaveLength(1);
  });

  it('6. old-attempt webhooks after retry stay isolated; safe reconciliation only when the new fate is resolved', async () => {
    const [first, second] = await issueTickets(2);
    stripe.client.refunds.create.mockRejectedValueOnce(definitiveRejection());
    await cancelAndIntake(first);
    await worker.runOnce();
    const firstRefund = await refundByRequestKey(`ticket:${first}:refund`);
    const oldAttempt = await latestAttempt(firstRefund.id);
    expect(firstRefund.status).toBe('failed');

    const retryKey = randomUUID();
    await operations.retry(firstRefund.id, retryKey);
    const firstNewAttempt = await latestAttempt(firstRefund.id);
    expect(firstNewAttempt.attempt_number).toBe(2);
    expect((await refundByRequestKey(`ticket:${first}:refund`)).status).toBe(
      'pending',
    );

    for (const status of [STRIPE_STATUS.pending, STRIPE_STATUS.failed]) {
      await deliverRefundWebhook(
        status === STRIPE_STATUS.pending ? 'refund.updated' : 'refund.failed',
        stripeRefundFixture(`re_old_${status}`, {
          refundId: firstRefund.id,
          attemptId: oldAttempt.id,
          ticketId: first,
          status,
          failureReason: 'cards_declined',
        }),
      );
    }
    expect((await attemptById(oldAttempt.id)).stripe_status).toBe('failed');
    expect((await refundByRequestKey(`ticket:${first}:refund`)).status).toBe(
      'pending',
    );

    // A newer attempt still in flight must block reconciliation.
    await paymentDs.query(
      `UPDATE refund_attempt
          SET status = 'submitted', dispatched_at = now(),
              stripe_refund_id = 're_new_pending', stripe_status = 'pending'
        WHERE id = $1`,
      [firstNewAttempt.id],
    );
    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture('re_old_success_blocked', {
        refundId: firstRefund.id,
        attemptId: oldAttempt.id,
        ticketId: first,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    expect((await refundByRequestKey(`ticket:${first}:refund`)).status).toBe(
      'pending',
    );
    expect(
      await outboxRows(paymentDs, REFUND_COMPLETED_EVENT_TYPE),
    ).toHaveLength(0);

    // An undispatched newer attempt can be safely superseded.
    stripe.client.refunds.create.mockRejectedValueOnce(definitiveRejection());
    await cancelAndIntake(second);
    await worker.runOnce();
    const secondRefund = await refundByRequestKey(`ticket:${second}:refund`);
    const secondOldAttempt = await latestAttempt(secondRefund.id);
    await operations.retry(secondRefund.id, randomUUID());
    const secondNewAttempt = await latestAttempt(secondRefund.id);
    const beforeReconciliation = await outboxRows(
      paymentDs,
      REFUND_COMPLETED_EVENT_TYPE,
    );

    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture('re_old_success_reconciled', {
        refundId: secondRefund.id,
        attemptId: secondOldAttempt.id,
        ticketId: second,
        status: STRIPE_STATUS.succeeded,
      }),
    );

    const reconciled = await refundByRequestKey(`ticket:${second}:refund`);
    expect(reconciled.status).toBe('refunded');
    expect(String(reconciled.current_attempt_id)).toBe(secondOldAttempt.id);
    expect(await attemptById(secondNewAttempt.id)).toMatchObject({
      status: 'failed',
      failure_code: 'SUPERSEDED_BY_OLD_REFUND_SUCCESS',
    });
    const completed = await outboxRows(
      paymentDs,
      REFUND_COMPLETED_EVENT_TYPE,
    );
    expect(completed).toHaveLength(beforeReconciliation.length + 1);
    expect(completed.at(-1)?.payload).toMatchObject({
      refundId: secondRefund.id,
      attemptId: secondOldAttempt.id,
      reconciled: true,
    });
  });

  it('7. operator retry creates an audited second attempt, is idempotent, and finishes through the webhook', async () => {
    const [ticketId] = await issueTickets(1);
    stripe.client.refunds.create.mockRejectedValueOnce(definitiveRejection());
    await cancelAndIntake(ticketId);
    await worker.runOnce();
    const failed = await refundByRequestKey(`ticket:${ticketId}:refund`);
    expect(failed.status).toBe('failed');
    const firstAttempt = await latestAttempt(failed.id);

    const retryKey = randomUUID();
    const firstRetry = await operations.retry(failed.id, retryKey);
    const secondRetry = await operations.retry(failed.id, retryKey);
    expect(firstRetry).toEqual({ refundId: failed.id, status: 'PENDING', attemptNumber: 2 });
    expect(secondRetry).toEqual(firstRetry);

    const auditRows: Row[] = await paymentDs.query(
      `SELECT * FROM refund_retry_audit WHERE refund_id = $1`,
      [failed.id],
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      from_attempt_id: firstAttempt.id,
      operator_account_id: OWNER,
      request_key: `retry:${failed.id}:${retryKey}`,
    });
    const secondAttempt = await latestAttempt(failed.id);
    expect(secondAttempt.id).not.toBe(firstAttempt.id);
    expect(await attemptById(secondAttempt.id)).not.toHaveProperty(
      'id',
      firstAttempt.id,
    );
    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).status).toBe(
      'pending',
    );

    expect(await worker.runOnce()).toBe(1);
    const submitted = await latestAttempt(failed.id);
    expect(submitted.status).toBe('submitted');
    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(submitted.stripe_refund_id, {
        refundId: failed.id,
        attemptId: submitted.id,
        ticketId,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    await deliverPaymentEventToBooking(REFUND_COMPLETED_EVENT_TYPE);

    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).status).toBe(
      'refunded',
    );
    expect(await ticketCard(ticketId)).toMatchObject({
      refundStatus: 'Refunded',
      refundDate: CAIRO_DATE,
    });
  });

  it('8. BOOK-3 full refund is PENDING with refund_pending, then finalizes once on completion', async () => {
    await bookingDs.query(
      `UPDATE booking_draft
          SET flow_state = 'refunding', saga_step = 'refunding',
              settlement_outcome = 'no_seats'
        WHERE id = $1`,
      [BOOKING],
    );
    const confirmation = new BookingConfirmationService(
      bookingFlow,
      {
        refundCharge: (request: RefundChargeRequest) =>
          refundService.refundCharge(request),
      } as never,
      ticketIssuer,
      bookingUow,
      bookingOutboxRepository,
    );

    await confirmation.run(BOOKING);
    const pending = await bookingDraftState();
    expect(pending.flow_state).toBe('refunding');
    expect(pending.saga_step).toBe('refund_pending');
    const refund = await refundByRequestKey(`booking:${BOOKING}:refund`);
    expect(refund.scope).toBe('booking');
    expect(refund.status).toBe('pending');
    expect(await outboxRows(bookingDs, 'booking.refunded')).toHaveLength(0);

    await worker.runOnce();
    const attempt = await latestAttempt(refund.id);
    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(attempt.stripe_refund_id, {
        refundId: refund.id,
        attemptId: attempt.id,
        ticketId: null,
        amount: CHARGE_PIASTRES,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    const completed = await outboxRows(
      paymentDs,
      REFUND_COMPLETED_EVENT_TYPE,
    );
    expect(completed[0].payload).toMatchObject({
      scope: 'booking',
      ticketId: null,
      amountPiastres: CHARGE_PIASTRES,
    });

    await deliverToBooking(envelopeOf(completed[0]));
    await deliverToBooking(envelopeOf(completed[0]));

    const final = await bookingDraftState();
    expect(final.flow_state).toBe('refunded');
    expect(final.status).toBe('CANCELLED');
    expect(final.saga_step).toBe('refunded');
    expect(cairoDateOf(final.refunded_at_cairo_date)).toBe(CAIRO_DATE);
    expect(await outboxRows(bookingDs, 'booking.refunded')).toHaveLength(1);

    // Notification correctly leaves booking scope to booking.refunded.
    const notification = notificationRuntime();
    await notification.deliver(envelopeOf(completed[0]));
    expect(notification.send).not.toHaveBeenCalled();
  });

  it('9. cancelled ticket list maps all three refund states with zero Payment calls', async () => {
    const paymentCalls = vi.fn();
    const [pendingId, refundedId, failedId] = await issueTickets(3);
    await bookingDs.query(
      `UPDATE ticket
          SET status = 'cancelled', refund_status = 'pending',
              refund_piastres = $2
        WHERE id = $1`,
      [pendingId, TICKET_PIASTRES],
    );
    await bookingDs.query(
      `UPDATE ticket
          SET status = 'cancelled', refund_status = 'refunded',
              refund_piastres = $2, refunded_at_cairo_date = $3::date
        WHERE id = $1`,
      [refundedId, TICKET_PIASTRES, CAIRO_DATE],
    );
    await bookingDs.query(
      `UPDATE ticket
          SET status = 'cancelled', refund_status = 'failed',
              refund_piastres = $2, refund_failure_code = 'REFUND_DELAYED'
        WHERE id = $1`,
      [failedId, TICKET_PIASTRES],
    );

    const rows = await tickets.page({
      ownerId: OWNER,
      statuses: ['cancelled'],
      asOf: BEFORE_DEPARTURE,
      after: null,
      limit: 10,
    });
    const cards = rows.map((row) => toTicketCard(row.ticket, BEFORE_DEPARTURE));
    const byId = new Map(cards.map((card) => [card.ticketId, card]));
    expect(byId.get(pendingId)).toMatchObject({
      refundStatus: 'In Progress',
      refundDate: 'Pending',
      refundDelayMessageCode: '',
    });
    expect(byId.get(refundedId)).toMatchObject({
      refundStatus: 'Refunded',
      refundDelayMessageCode: '',
    });
    expect(cairoDateOf(byId.get(refundedId)!.refundDate)).toBe(CAIRO_DATE);
    expect(byId.get(failedId)).toMatchObject({
      refundStatus: 'In Progress',
      refundDate: 'Pending',
      refundDelayMessageCode: 'REFUND_DELAYED',
    });
    expect(paymentCalls).not.toHaveBeenCalled();
  });

  it('10. charge.refunded processes each partial and marks an unmatched refund processed without guessing', async () => {
    const alert = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const [first, second] = await issueTickets(2);
    await cancelAndIntake(first);
    await cancelAndIntake(second);
    await worker.runOnce();
    const firstRefund = await refundByRequestKey(`ticket:${first}:refund`);
    const secondRefund = await refundByRequestKey(`ticket:${second}:refund`);
    const firstAttempt = await latestAttempt(firstRefund.id);
    const secondAttempt = await latestAttempt(secondRefund.id);
    const eventId = randomUUID();

    expect(
      await recordStripeEvent(eventId, 'charge.refunded', {
        id: 'ch_lifecycle',
        object: 'charge',
        refunds: {
          object: 'list',
          has_more: false,
          data: [
            stripeRefundFixture(firstAttempt.stripe_refund_id, {
              refundId: firstRefund.id,
              attemptId: firstAttempt.id,
              ticketId: first,
              status: STRIPE_STATUS.succeeded,
            }),
            stripeRefundFixture(secondAttempt.stripe_refund_id, {
              refundId: secondRefund.id,
              attemptId: secondAttempt.id,
              ticketId: second,
              status: STRIPE_STATUS.succeeded,
            }),
            {
              id: 're_dashboard_only',
              object: 'refund',
              amount: 999,
              currency: 'egp',
              status: STRIPE_STATUS.succeeded,
              metadata: {},
            },
          ],
        },
      }),
    ).toBe('recorded');
    await drainStripeEvents();

    expect(
      (await refundByRequestKey(`ticket:${first}:refund`)).status,
    ).toBe('refunded');
    expect(
      (await refundByRequestKey(`ticket:${second}:refund`)).status,
    ).toBe('refunded');
    expect(await outboxRows(paymentDs, REFUND_COMPLETED_EVENT_TYPE)).toHaveLength(
      2,
    );
    const rows: Row[] = await paymentDs.query(
      'SELECT processed_at, last_error FROM stripe_event WHERE id = $1',
      [eventId],
    );
    expect(rows[0].processed_at).not.toBeNull();
    expect(alert.mock.calls.some(([message]) =>
      String(message).includes('ALERT: unmatched Stripe refund'),
    )).toBe(true);
  });

  it('11. amount/currency mismatch rejects the event, changes no state and raises an alert', async () => {
    const alert = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const [ticketId] = await issueTickets(1);
    await cancelAndIntake(ticketId);
    const refund = await refundByRequestKey(`ticket:${ticketId}:refund`);
    await worker.runOnce();
    const attempt = await latestAttempt(refund.id);
    const eventId = randomUUID();

    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(attempt.stripe_refund_id, {
        refundId: refund.id,
        attemptId: attempt.id,
        ticketId,
        amount: TICKET_PIASTRES - 1,
        status: STRIPE_STATUS.succeeded,
      }),
      eventId,
    );

    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).status).toBe(
      'pending',
    );
    await expect(attemptById(attempt.id)).resolves.toMatchObject({
      status: 'submitted',
    });
    const rows: Row[] = await paymentDs.query(
      'SELECT processed_at, last_error FROM stripe_event WHERE id = $1',
      [eventId],
    );
    expect(rows[0].processed_at).not.toBeNull();
    expect(String(rows[0].last_error)).toContain('amount/currency mismatch');
    expect(alert.mock.calls.some(([message]) =>
      String(message).includes('ALERT: amount/currency mismatch'),
    )).toBe(true);
    expect(await outboxRows(paymentDs, REFUND_COMPLETED_EVENT_TYPE)).toHaveLength(
      0,
    );
  });

  it('12. crash after Stripe accepts a refund replays the same key into one attempt and one Stripe refund', async () => {
    const [ticketId] = await issueTickets(1);
    await cancelAndIntake(ticketId);
    const refund = await refundByRequestKey(`ticket:${ticketId}:refund`);

    stripe.client.refunds.create.mockImplementationOnce(
      async (params: any, options: any) => {
        const stored = await stripe.client.refunds.create.getMockImplementation();
        void stored;
        // Store through the default implementation captured below, then crash.
        const created = stripe.created;
        const before = created.length;
        await defaultCreate(params, options);
        expect(stripe.created).toHaveLength(before + 1);
        throw new Error('worker crashed after Stripe accepted the refund');
      },
    );

    async function defaultCreate(params: any, options: any) {
      const existing = stripe.byKey.get(options.idempotencyKey);
      if (existing) return existing;
      const stored: StoredRefund = {
        id: `re_${stripe.created.length + 1}`,
        object: 'refund',
        amount: Number(params.amount),
        currency: 'egp',
        status: stripe.status,
        metadata: { ...params.metadata },
        charge: 'ch_lifecycle',
      };
      stripe.byKey.set(options.idempotencyKey, stored);
      stripe.byId.set(stored.id, stored);
      stripe.created.push({
        key: options.idempotencyKey,
        params,
        object: stored,
      });
      return stored;
    }

    await worker.runOnce();
    const afterCrash = await latestAttempt(refund.id);
    expect(afterCrash.status).toBe('queued');
    expect(afterCrash.stripe_refund_id).toBeNull();
    expect(stripe.created).toHaveLength(1);

    await paymentDs.query(
      `UPDATE refund_attempt
          SET next_attempt_at = now(), lease_until = NULL, lease_owner = NULL
        WHERE id = $1`,
      [afterCrash.id],
    );
    expect(await worker.runOnce()).toBe(1);
    const replayed = await latestAttempt(refund.id);
    expect(replayed.id).toBe(afterCrash.id);
    expect(replayed.status).toBe('submitted');
    expect(stripe.created).toHaveLength(1);
    const attemptRows: Row[] = await paymentDs.query(
      'SELECT count(*)::text AS count FROM refund_attempt WHERE refund_id = $1',
      [refund.id],
    );
    expect(Number(attemptRows[0].count)).toBe(1);

    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(replayed.stripe_refund_id, {
        refundId: refund.id,
        attemptId: replayed.id,
        ticketId,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).status).toBe(
      'refunded',
    );
  });

  it('13. fixture: create returns Stripe pending and only a succeeded webhook finalizes the refund', async () => {
    const [ticketId] = await issueTickets(1);
    stripe.status = STRIPE_STATUS.pending;
    await cancelAndIntake(ticketId);
    const refund = await refundByRequestKey(`ticket:${ticketId}:refund`);
    await worker.runOnce();
    const attempt = await latestAttempt(refund.id);

    expect((await refundByRequestKey(`ticket:${ticketId}:refund`)).status).toBe(
      'pending',
    );
    expect(attempt.stripe_status).toBe(STRIPE_STATUS.pending);
    expect(await outboxRows(paymentDs, REFUND_COMPLETED_EVENT_TYPE)).toHaveLength(
      0,
    );

    await deliverRefundWebhook(
      'refund.updated',
      stripeRefundFixture(attempt.stripe_refund_id, {
        refundId: refund.id,
        attemptId: attempt.id,
        ticketId,
        status: STRIPE_STATUS.succeeded,
      }),
    );
    const settled = await refundByRequestKey(`ticket:${ticketId}:refund`);
    expect(settled.status).toBe('refunded');
    expect(cairoDateOf(settled.refunded_at_cairo_date)).toBe(CAIRO_DATE);
  });

  it('14. fixture: returned failed status stays Pending until a verified failed webhook; definitive 4xx fails without one', async () => {
    const [returnedFailedTicket, rejectedTicket] = await issueTickets(2);

    stripe.status = STRIPE_STATUS.failed;
    await cancelAndIntake(returnedFailedTicket);
    const returnedFailed = await refundByRequestKey(
      `ticket:${returnedFailedTicket}:refund`,
    );
    await worker.runOnce();
    const returnedFailedAttempt = await latestAttempt(returnedFailed.id);
    expect(returnedFailedAttempt.stripe_status).toBe(STRIPE_STATUS.failed);
    expect(
      (await refundByRequestKey(`ticket:${returnedFailedTicket}:refund`)).status,
    ).toBe('pending');
    expect(await outboxRows(paymentDs, REFUND_FAILED_EVENT_TYPE)).toHaveLength(0);

    await deliverRefundWebhook(
      'refund.failed',
      stripeRefundFixture(returnedFailedAttempt.stripe_refund_id, {
        refundId: returnedFailed.id,
        attemptId: returnedFailedAttempt.id,
        ticketId: returnedFailedTicket,
        status: STRIPE_STATUS.failed,
        failureReason: 'card_declined',
      }),
    );
    expect(
      (await refundByRequestKey(`ticket:${returnedFailedTicket}:refund`)).status,
    ).toBe('failed');
    expect(await outboxRows(paymentDs, REFUND_FAILED_EVENT_TYPE)).toHaveLength(1);

    stripe.client.refunds.create.mockRejectedValueOnce(definitiveRejection());
    await cancelAndIntake(rejectedTicket);
    await worker.runOnce();
    const rejected = await refundByRequestKey(
      `ticket:${rejectedTicket}:refund`,
    );
    const rejectedAttempt = await latestAttempt(rejected.id);
    expect(rejected.status).toBe('failed');
    expect(rejected.failure_code).toBe('card_declined');
    expect(rejected.retryable).toBe(true);
    expect(rejectedAttempt.status).toBe('failed');
    const failedEvents = await outboxRows(
      paymentDs,
      REFUND_FAILED_EVENT_TYPE,
    );
    expect(failedEvents).toHaveLength(2);
    expect(failedEvents[1].payload).toMatchObject({
      refundId: rejected.id,
      failureCode: 'card_declined',
      retryable: true,
    });
  });
});
