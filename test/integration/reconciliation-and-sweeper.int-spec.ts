import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Observable } from 'rxjs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSource } from 'typeorm';
import { EVENT_TYPES } from '@app/contracts';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import { TypeOrmOutboxRepository } from '@app/messaging';

import { BookingDraftEntity } from '../../apps/booking/src/modules/draft/entities/booking-draft.entity.js';
import { TicketEntity } from '../../apps/booking/src/modules/flow/entities/ticket.entity.js';
import { BookingFlowRepository } from '../../apps/booking/src/modules/flow/repositories/booking-flow.repository.js';
import { TripDisruptionRepository } from '../../apps/booking/src/modules/flow/repositories/trip-disruption.repository.js';
import { BookingConfirmationService } from '../../apps/booking/src/modules/flow/services/booking-confirmation.service.js';
import { BookingFlowService } from '../../apps/booking/src/modules/flow/services/booking-flow.service.js';
import { BookingReconciliationService } from '../../apps/booking/src/modules/flow/services/booking-reconciliation.service.js';
import { BookingSagaSweeperService } from '../../apps/booking/src/modules/flow/services/booking-saga-sweeper.service.js';
import { TicketIssuerService } from '../../apps/booking/src/modules/flow/services/ticket-issuer.service.js';
import type { FlowGrpcClientsService } from '../../apps/booking/src/modules/flow/services/flow-grpc-clients.service.js';
import type { TripDisruptionService } from '../../apps/booking/src/modules/flow/services/trip-disruption.service.js';

import { PaymentChargeEntity } from '../../apps/payment/src/modules/charges/entities/payment-charge.entity.js';
import { ReconciliationAuditEntity } from '../../apps/payment/src/modules/charges/entities/reconciliation-audit.entity.js';
import { ReconciliationDiscrepancyEntity } from '../../apps/payment/src/modules/charges/entities/reconciliation-discrepancy.entity.js';
import { ReconciliationRunEntity } from '../../apps/payment/src/modules/charges/entities/reconciliation-run.entity.js';
import { RefundAttemptEntity } from '../../apps/payment/src/modules/charges/entities/refund-attempt.entity.js';
import { RefundEntity } from '../../apps/payment/src/modules/charges/entities/refund.entity.js';
import { PaymentChargeRepository } from '../../apps/payment/src/modules/charges/repositories/payment-charge.repository.js';
import { ReconciliationRepository } from '../../apps/payment/src/modules/charges/repositories/reconciliation.repository.js';
import { RefundAttemptRepository } from '../../apps/payment/src/modules/charges/repositories/refund-attempt.repository.js';
import { RefundRepository } from '../../apps/payment/src/modules/charges/repositories/refund.repository.js';
import { StripeReconciliationService } from '../../apps/payment/src/modules/charges/services/stripe-reconciliation.service.js';

import {
  bookingDataSource,
  closeBookingDataSource,
  truncateBooking,
} from './support/booking-database.js';
import {
  paymentDataSource,
  closePaymentDataSource,
  truncatePayment,
} from './support/payment-database.js';
import {
  TEST_TRAVEL_CLASS,
  testQuotedLeg,
  testTicketSigner,
} from './support/ticket-fixture.js';

let bookingDs: DataSource;
let paymentDs: DataSource;

function buildBookingStack(overrides?: {
  settlementOutcome?: 'SOLD' | 'REALLOCATED' | 'NO_SEATS';
  failSettlement?: boolean;
}) {
  const unitOfWork = new TypeOrmUnitOfWork(new DataSourceInitializer(bookingDs));
  const outbox = new TypeOrmOutboxRepository(new DataSourceInitializer(bookingDs));
  const flowRepo = new BookingFlowRepository(
    bookingDs.getRepository(BookingDraftEntity),
    bookingDs.getRepository(TicketEntity),
  );
  const disruptionRepo = new TripDisruptionRepository(
    bookingDs.getRepository(TicketEntity),
  );

  const clients = {
    isTripCancelled: vi.fn().mockResolvedValue(false),
    settleHold: vi.fn(async (req: { bookingKey: string }) => {
      if (overrides?.failSettlement) {
        throw new Error('inventory grpc unavailable');
      }
      const outcome = overrides?.settlementOutcome ?? 'SOLD';
      if (outcome === 'NO_SEATS') {
        return { outcome: 'NO_SEATS', assignments: [] };
      }
      const draft = await flowRepo.findById(req.bookingKey);
      const leg = draft?.holdIntent?.legs[0];
      const pax = draft?.holdIntent?.passengerRefs[0] ?? 'pax-1';
      return {
        outcome,
        assignments: [
          {
            passengerRef: pax,
            tripId: leg?.tripId ?? randomUUID(),
            coachNumber: 1,
            seatNumber: outcome === 'REALLOCATED' ? '9B' : '1A',
            tripSeatId: randomUUID(),
            outcome,
            label: 'Standard',
          },
        ],
      };
    }),
    releaseHold: vi.fn().mockResolvedValue({ state: 'RELEASED' }),
    cancelCharge: vi.fn().mockResolvedValue({ status: 'CANCELLED' }),
    refundCharge: vi.fn().mockResolvedValue({
      status: 'REFUNDED',
      refundId: randomUUID(),
      amountPiastres: 10000,
      refundedAtCairoDate: '2026-12-04',
    }),
    getRefundStatus: vi.fn().mockResolvedValue({
      found: true,
      refundId: '',
      status: 'REFUNDED',
      amountPiastres: 10000,
      refundedAtCairoDate: '2026-12-04',
      failureCode: '',
      attemptNumber: 1,
    }),
    startCharge: vi.fn().mockResolvedValue({
      paymentReference: randomUUID(),
      clientSecret: 'cs_test',
    }),
  } as unknown as FlowGrpcClientsService;

  const draftsService = {
    releaseHold: vi.fn().mockResolvedValue({
      holdState: 'RELEASED',
      reconciliationPending: false,
    }),
  } as any;
  const clsStub = { get: () => randomUUID() } as any;

  const issuer = new TicketIssuerService(testTicketSigner());
  const confirmation = new BookingConfirmationService(
    flowRepo,
    clients,
    issuer,
    unitOfWork,
    outbox,
  );
  const flowService = new BookingFlowService(
    flowRepo,
    draftsService,
    clients,
    clsStub,
    unitOfWork,
    outbox,
  );
  const disruptionService = {
    driveCancellationRun: vi.fn(),
  } as unknown as TripDisruptionService;
  const reconBooking = new BookingReconciliationService(flowRepo, confirmation);
  const sweeper = new BookingSagaSweeperService(
    flowRepo,
    disruptionRepo,
    flowService,
    confirmation,
    disruptionService,
    unitOfWork,
    outbox,
  );

  return {
    unitOfWork,
    outbox,
    flowRepo,
    disruptionRepo,
    clients,
    confirmation,
    flowService,
    reconBooking,
    sweeper,
  };
}

function buildPaymentReconciler(
  bookingService: BookingReconciliationService,
  stripeState: {
    intents?: any[];
    refunds?: any[];
    createRefund?: ReturnType<typeof vi.fn>;
    failMidRun?: boolean;
  },
) {
  const unitOfWork = new TypeOrmUnitOfWork(new DataSourceInitializer(paymentDs));
  const outbox = new TypeOrmOutboxRepository(new DataSourceInitializer(paymentDs));
  const repo = new ReconciliationRepository(
    paymentDs.getRepository(ReconciliationRunEntity),
    paymentDs.getRepository(ReconciliationDiscrepancyEntity),
    paymentDs.getRepository(ReconciliationAuditEntity),
  );
  const charges = new PaymentChargeRepository(
    paymentDs.getRepository(PaymentChargeEntity),
  );
  const refunds = new RefundRepository(paymentDs.getRepository(RefundEntity));
  const attempts = new RefundAttemptRepository(
    paymentDs.getRepository(RefundAttemptEntity),
  );

  const createRefund =
    stripeState.createRefund ??
    vi.fn(async (input: any) => ({
      stripeRefundId: `re_${randomUUID().slice(0, 8)}`,
      status: 'succeeded',
      idempotencyKey: input.idempotencyKey,
    }));

  const stripe = {
    listPaymentIntentsWindow: vi.fn(async () => ({
      data: stripeState.intents ?? [],
      hasMore: false,
    })),
    listRefundsWindow: vi.fn(async () => {
      if (stripeState.failMidRun) {
        throw new Error('Stripe API unreachable mid-run');
      }
      return {
        data: stripeState.refunds ?? [],
        hasMore: false,
      };
    }),
    listRefundsByPaymentIntent: vi.fn(async (piId: string) => ({
      data: (stripeState.refunds ?? []).filter((r) => r.payment_intent === piId),
      hasMore: false,
    })),
    retrievePaymentIntent: vi.fn(async (piId: string) => {
      const hit = (stripeState.intents ?? []).find((pi) => pi.id === piId);
      if (!hit) {
        const err: any = new Error('No such payment_intent');
        err.code = 'resource_missing';
        err.statusCode = 404;
        throw err;
      }
      return hit;
    }),
    createRefund,
  };

  const rxBookingGrpc = {
    getReconciliationSnapshot: (req: any) =>
      new Observable((sub) => {
        bookingService
          .getReconciliationSnapshot(req)
          .then((res) => {
            sub.next(res);
            sub.complete();
          })
          .catch((e) => sub.error(e));
      }),
    reconcilePaidBooking: (req: any) =>
      new Observable((sub) => {
        bookingService
          .reconcilePaidBooking(req)
          .then((res) => {
            sub.next(res);
            sub.complete();
          })
          .catch((e) => sub.error(e));
      }),
  };

  const service = new StripeReconciliationService(
    stripe as never,
    rxBookingGrpc as never,
    repo,
    charges,
    refunds,
    attempts,
    unitOfWork,
    outbox,
    { lockRetryMs: 5, manualWaitTimeoutMs: 50 },
  );

  return { service, stripe, createRefund, repo };
}

async function seedBookingDraft(props: {
  id?: string;
  userId?: string;
  flowState: string;
  status?: string;
  totalPiastres?: number;
  holdId?: string | null;
  paymentAttempted?: boolean;
  paymentReference?: string | null;
  paymentSucceededAt?: Date | null;
  sagaStep?: string | null;
  sagaAttempts?: number;
  expiresAt?: Date | null;
  updatedAt?: Date;
  createdAt?: Date;
  compensationStatus?: string;
}) {
  const id = props.id ?? randomUUID();
  const userId = props.userId ?? randomUUID();
  const tripId = randomUUID();
  const originStationId = randomUUID();
  const destinationStationId = randomUUID();
  const departs = new Date(Date.now() + 48 * 3600_000).toISOString();
  const arrives = new Date(Date.now() + 51 * 3600_000).toISOString();
  const paxRef = randomUUID();

  const holdIntent = {
    legs: [
      {
        tripId,
        originStationId,
        destinationStationId,
        travelClassId: TEST_TRAVEL_CLASS.id,
      },
    ],
    passengerRefs: [paxRef],
    preferences: { preference: 'NONE' },
  };
  const quotedLegs = [
    {
      ...testQuotedLeg(tripId, { departs, arrives }),
      originStationId,
      destinationStationId,
    },
  ];
  const passengers = [
    {
      passengerRef: paxRef,
      displayName: 'Nadia Ali',
      maskedNationalId: '**********4321',
      identities: [],
    },
  ];

  await bookingDs.query(
    `INSERT INTO booking_draft (
       id, user_id, flow_state, status, total_piastres,
       hold_id, hold_intent, travel_class, quoted_legs, passenger_snapshot,
       payment_attempted, payment_reference, payment_succeeded_at,
       saga_step, saga_attempts, expires_at, compensation_status,
       resume_next_attempt_at, created_at, updated_at
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,now(),$18,$19)`,
    [
      id,
      userId,
      props.flowState,
      props.status ?? 'PENDING',
      props.totalPiastres ?? 10000,
      props.holdId === undefined ? randomUUID() : props.holdId,
      JSON.stringify(holdIntent),
      JSON.stringify(TEST_TRAVEL_CLASS),
      JSON.stringify(quotedLegs),
      JSON.stringify(passengers),
      props.paymentAttempted ?? false,
      props.paymentReference ?? null,
      props.paymentSucceededAt ?? null,
      props.sagaStep ?? null,
      props.sagaAttempts ?? 0,
      props.expiresAt ?? new Date(Date.now() + 600_000),
      props.compensationStatus ?? 'none',
      props.createdAt ?? new Date(Date.now() - 180_000),
      props.updatedAt ?? new Date(Date.now() - 180_000),
    ],
  );
  return { id, userId, tripId, paxRef };
}

beforeEach(async () => {
  bookingDs = await bookingDataSource();
  await truncateBooking(bookingDs);
  paymentDs = await paymentDataSource();
  await truncatePayment(paymentDs);
});

afterAll(async () => {
  await closeBookingDataSource();
  await closePaymentDataSource();
});

describe('PLAT-4 Integration: Stripe reconciliation & stuck-saga sweeper (real Postgres)', () => {
  it('completes charged-without-tickets (§6.5) with same seats, reallocated seats (+ event), or full refund', async () => {
    const oldUnix = Math.floor((Date.now() - 180_000) / 1000);

    // Case 1: SOLD (same seats)
    const b1 = await seedBookingDraft({
      flowState: 'expired',
      status: 'PENDING',
      totalPiastres: 10000,
    });
    const stack1 = buildBookingStack({ settlementOutcome: 'SOLD' });
    const rec1 = buildPaymentReconciler(stack1.reconBooking, {
      intents: [
        {
          id: 'pi_sold',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: oldUnix,
          metadata: { bookingReference: b1.id },
        },
      ],
    });
    const run1 = await rec1.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
    });
    expect(run1?.run.status).toBe('completed');
    expect(run1?.run.repairsCount).toBe(1);
    const tickets1 = await stack1.flowRepo.findTickets(b1.id);
    expect(tickets1).toHaveLength(1);
    const draft1After = await stack1.flowRepo.findById(b1.id);
    expect(draft1After?.flowState).toBe('confirmed');

    // Case 2: REALLOCATED (different seats + seats changed event)
    const b2 = await seedBookingDraft({
      flowState: 'expired',
      status: 'PENDING',
      totalPiastres: 10000,
    });
    const stack2 = buildBookingStack({ settlementOutcome: 'REALLOCATED' });
    const rec2 = buildPaymentReconciler(stack2.reconBooking, {
      intents: [
        {
          id: 'pi_realloc',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: oldUnix,
          metadata: { bookingReference: b2.id },
        },
      ],
    });
    await rec2.service.runReconciliation({ window: 'recent', actorType: 'job' });
    const draft2After = await stack2.flowRepo.findById(b2.id);
    expect(draft2After?.flowState).toBe('confirmed');
    expect(draft2After?.seatsChanged).toBe(true);
    const seatsChangedOutbox = await bookingDs.query(
      `SELECT event_type FROM outbox_event WHERE event_type = $1`,
      [EVENT_TYPES.bookingSeatsChanged],
    );
    expect(seatsChangedOutbox).toHaveLength(1);

    // Case 3: NO_SEATS (full refund + refunded)
    const b3 = await seedBookingDraft({
      flowState: 'expired',
      status: 'PENDING',
      totalPiastres: 10000,
    });
    const stack3 = buildBookingStack({ settlementOutcome: 'NO_SEATS' });
    const rec3 = buildPaymentReconciler(stack3.reconBooking, {
      intents: [
        {
          id: 'pi_noseats',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: oldUnix,
          metadata: { bookingReference: b3.id },
        },
      ],
    });
    await rec3.service.runReconciliation({ window: 'recent', actorType: 'job' });
    const draft3After = await stack3.flowRepo.findById(b3.id);
    expect(draft3After?.flowState).toBe('refunded');
    const refundedOutbox = await bookingDs.query(
      `SELECT event_type FROM outbox_event WHERE event_type = $1`,
      [EVENT_TYPES.bookingRefunded],
    );
    expect(refundedOutbox).toHaveLength(1);
  });

  it('leaves fresh charges (3s old) untouched and never auto-voids tickets without a charge', async () => {
    const freshUnix = Math.floor((Date.now() - 3_000) / 1000);
    const bFresh = await seedBookingDraft({
      flowState: 'awaiting_payment',
      totalPiastres: 10000,
      createdAt: new Date(Date.now() - 3_000),
      updatedAt: new Date(Date.now() - 3_000),
    });

    const bFreeRider = await seedBookingDraft({
      flowState: 'confirmed',
      status: 'CONFIRMED',
      totalPiastres: 10000,
      createdAt: new Date(Date.now() - 180_000),
      updatedAt: new Date(Date.now() - 180_000),
    });
    const stack = buildBookingStack();
    const ticketId = randomUUID();
    await bookingDs.query(
      `INSERT INTO ticket (id, ticket_number, booking_reference, trip_id, passenger_ref, coach_number, seat_number, qr_payload, status)
       VALUES ($1, 'TKT-FREE-1', $2, $3, $4, 1, '1A', 'signed-qr', 'active')`,
      [ticketId, bFreeRider.id, bFreeRider.tripId, bFreeRider.paxRef],
    );

    const rec = buildPaymentReconciler(stack.reconBooking, {
      intents: [
        {
          id: 'pi_fresh',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: freshUnix,
          metadata: { bookingReference: bFresh.id },
        },
      ],
    });

    const res = await rec.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
    });

    expect((await stack.flowRepo.findById(bFresh.id))?.flowState).toBe(
      'awaiting_payment',
    );
    expect(res?.run.findingsCount).toBe(1);
    expect(res?.run.repairsCount).toBe(0);

    const [{ status: ticketStatus }] = await bookingDs.query(
      `SELECT status FROM ticket WHERE id = $1`,
      [ticketId],
    );
    expect(ticketStatus).toBe('active');
    const [disc] = await paymentDs.query(
      `SELECT category, status FROM reconciliation_discrepancy WHERE booking_reference = $1`,
      [bFreeRider.id],
    );
    expect(disc).toEqual({
      category: 'TICKETS_WITHOUT_CHARGE',
      status: 'flagged',
    });
  });

  it('repairs missing & lost refunds idempotently, flags manual dashboard refunds, and aborts cleanly on Stripe outage', async () => {
    const oldDate = new Date(Date.now() - 300_000);
    const oldUnix = Math.floor(oldDate.getTime() / 1000);
    const lostStripeCreatedUnix = Math.floor(
      Date.parse('2025-06-15T22:30:00Z') / 1000,
    );

    const charge1 = randomUUID();
    const book1 = randomUUID();
    const charge2 = randomUUID();
    const book2 = randomUUID();
    const refundMissingId = randomUUID();
    const attemptMissingId = randomUUID();
    const refundLostId = randomUUID();
    const attemptLostId = randomUUID();

    await paymentDs.query(
      `INSERT INTO payment_charge (id, booking_reference, idempotency_key, amount_piastres, currency, status, stripe_payment_intent_id)
       VALUES ($1,$2,$3,10000,'EGP','succeeded','pi_m1'), ($4,$5,$6,8000,'EGP','succeeded','pi_l1')`,
      [charge1, book1, `c:${book1}`, charge2, book2, `c:${book2}`],
    );

    await paymentDs.query(
      `INSERT INTO refund (id, charge_id, booking_reference, scope, account_id, amount_piastres, status, request_key, source, created_at, updated_at)
       VALUES ($1,$2,$3,'booking',$4,10000,'pending','req-missing','booking_refund',$5,$5),
              ($6,$7,$8,'booking',$9,8000,'pending','req-lost','booking_refund',$5,$5)`,
      [
        refundMissingId,
        charge1,
        book1,
        randomUUID(),
        oldDate,
        refundLostId,
        charge2,
        book2,
        randomUUID(),
      ],
    );
    await paymentDs.query(
      `INSERT INTO refund_attempt (id, refund_id, attempt_number, status, stripe_idempotency_key, stripe_refund_id, first_submitted_at)
       VALUES ($1,$2,1,'submitted','req-missing:1',NULL,$3),
              ($4,$5,1,'submitted','req-lost:1','re_lost_1',$3)`,
      [attemptMissingId, refundMissingId, oldDate, attemptLostId, refundLostId],
    );
    await paymentDs.query(
      `UPDATE refund SET current_attempt_id = $2 WHERE id = $1`,
      [refundMissingId, attemptMissingId],
    );
    await paymentDs.query(
      `UPDATE refund SET current_attempt_id = $2 WHERE id = $1`,
      [refundLostId, attemptLostId],
    );

    const stack = buildBookingStack();
    const stripeState = {
      intents: [
        {
          id: 'pi_m1',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: oldUnix,
          metadata: { bookingReference: book1 },
        },
        {
          id: 'pi_l1',
          status: 'succeeded',
          amount: 8000,
          amount_received: 8000,
          currency: 'egp',
          created: oldUnix,
          metadata: { bookingReference: book2 },
        },
      ],
      refunds: [
        {
          id: 're_lost_1',
          payment_intent: 'pi_l1',
          amount: 8000,
          currency: 'egp',
          status: 'succeeded',
          created: lostStripeCreatedUnix,
          metadata: { refund_id: refundLostId, attempt_id: attemptLostId },
        },
        {
          id: 're_manual_dashboard',
          payment_intent: 'pi_other',
          amount: 4500,
          currency: 'egp',
          status: 'succeeded',
          created: oldUnix,
          metadata: {},
        },
      ],
      failMidRun: true,
    };

    const rec = buildPaymentReconciler(stack.reconBooking, stripeState);

    // Mid-run outage -> aborts and repairs nothing
    const aborted = await rec.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
    });
    expect(aborted?.run.status).toBe('aborted');
    expect(rec.createRefund).not.toHaveBeenCalled();

    // Restore Stripe and run twice in parallel / sequence
    stripeState.failMidRun = false;
    const [r1, r2] = await Promise.all([
      rec.service.runReconciliation({ window: 'recent', actorType: 'job' }),
      rec.service.runReconciliation({ window: 'recent', actorType: 'job' }),
    ]);

    const ran = [r1, r2].filter(Boolean);
    expect(ran.length).toBeGreaterThanOrEqual(1);

    // Run a second sequential pass -> repeat finds identical findings and zero extra repairs
    const r3 = await rec.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
    });
    expect(r3?.run.repairsCount).toBe(0);
    expect(rec.createRefund).toHaveBeenCalledTimes(1);
    expect(rec.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'req-missing:1' }),
    );

    const [lostRow] = await paymentDs.query(
      `SELECT status, to_char(refunded_at_cairo_date, 'YYYY-MM-DD') AS dt FROM refund WHERE id = $1`,
      [refundLostId],
    );
    expect(lostRow).toEqual({ status: 'refunded', dt: '2025-06-16' });

    const [manualFlag] = await paymentDs.query(
      `SELECT category, status FROM reconciliation_discrepancy WHERE stripe_object_id = 're_manual_dashboard'`,
    );
    expect(manualFlag).toEqual({
      category: 'UNMATCHED_STRIPE_REFUND',
      status: 'flagged',
    });
  });

  it('sweeps expired awaiting_payment + margin, settles concurrent webhook/sweeper race cleanly, and parks after 12 failures', async () => {
    // 1. Expired awaiting_payment past 30s margin -> compensated (hold released + PI cancelled)
    const bExpired = await seedBookingDraft({
      flowState: 'awaiting_payment',
      paymentAttempted: true,
      paymentReference: randomUUID(),
      expiresAt: new Date(Date.now() - 45_000),
      updatedAt: new Date(Date.now() - 120_000),
    });

    // 2. Concurrent race: overdue awaiting_payment swept at same instant as late beginConfirming
    const bRace = await seedBookingDraft({
      flowState: 'awaiting_payment',
      paymentAttempted: true,
      paymentReference: randomUUID(),
      expiresAt: new Date(Date.now() - 45_000),
      updatedAt: new Date(Date.now() - 120_000),
    });

    const stack = buildBookingStack();
    const [sweepRes, wonBeginConfirming] = await Promise.all([
      stack.sweeper.sweepScheduled(),
      stack.flowRepo.beginConfirming({
        bookingReference: bRace.id,
        paymentEventId: `evt_race_${randomUUID()}`,
        paymentReference: randomUUID(),
        amountPiastres: 10000,
        currency: 'EGP',
      }),
    ]);

    expect(sweepRes).not.toBeNull();
    const expAfter = await stack.flowRepo.findById(bExpired.id);
    expect(expAfter?.flowState).toBe('expired');
    expect(expAfter?.compensationStatus).toBe('complete');
    expect(expAfter?.holdReleased).toBe(true);
    expect(expAfter?.chargeCancelled).toBe(true);

    const raceAfter = await stack.flowRepo.findById(bRace.id);
    // Exactly one outcome: either confirmed (if beginConfirming ran before compensation) or expired+compensated (or late_payment)!
    expect(
      (wonBeginConfirming && raceAfter?.chargeCancelled === false) ||
        (raceAfter?.flowState === 'expired' &&
          ['complete', 'late_payment'].includes(
            raceAfter.compensationStatus ?? '',
          )),
    ).toBe(true);

    // 3. Parked after 12 attempts -> visible & skippable, then unparked by operator
    const bStuck = await seedBookingDraft({
      flowState: 'confirming',
      paymentAttempted: true,
      paymentSucceededAt: new Date(Date.now() - 180_000),
      sagaStep: 'payment_recorded',
      sagaAttempts: 12,
      updatedAt: new Date(Date.now() - 180_000),
    });

    await stack.sweeper.sweepManual({ actorAccountId: 'op-1' });
    const parkedList = await stack.sweeper.listParked(10);
    expect(parkedList.items.some((i) => i.targetId === bStuck.id)).toBe(true);
    const stuckRow = await stack.flowRepo.findById(bStuck.id);
    expect(stuckRow?.flowState).toBe('confirming');
    expect(stuckRow?.parkedAt).not.toBeNull();

    await stack.sweeper.unpark({
      targetId: bStuck.id,
      actorAccountId: 'op-1',
    });
    const afterUnpark = await stack.flowRepo.findById(bStuck.id);
    expect(afterUnpark?.parkedAt).toBeNull();
    expect(afterUnpark?.sagaAttempts).toBe(0);
  });
});
