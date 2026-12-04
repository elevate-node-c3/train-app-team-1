import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { ErrorCode, EVENT_TYPES } from '@app/contracts';
import { StripeReconciliationService } from './stripe-reconciliation.service.js';

function makeHarness(overrides?: {
  stripeIntents?: any[];
  stripeRefunds?: any[];
  localCharges?: any[];
  localRefunds?: any[];
  attempts?: any[];
  bookingSnapshot?: any[];
  throwStripe?: Error;
  throwBooking?: Error;
  lockAcquired?: boolean;
}) {
  const stripe = {
    listPaymentIntentsWindow: vi.fn(async () => {
      if (overrides?.throwStripe) throw overrides.throwStripe;
      return { data: overrides?.stripeIntents ?? [], hasMore: false };
    }),
    listRefundsWindow: vi.fn(async () => {
      if (overrides?.throwStripe) throw overrides.throwStripe;
      return { data: overrides?.stripeRefunds ?? [], hasMore: false };
    }),
    listRefundsByPaymentIntent: vi.fn(async () => ({ data: [], hasMore: false })),
    retrievePaymentIntent: vi.fn(),
    createRefund: vi.fn(async (input: any) => ({
      stripeRefundId: 're_created_1',
      status: 'succeeded',
      idempotencyKey: input.idempotencyKey,
    })),
    retrieveRefund: vi.fn(),
  };

  const bookingClient = {
    getReconciliationSnapshot: vi.fn(() =>
      overrides?.throwBooking
        ? throwError(() => overrides.throwBooking)
        : of({ bookings: overrides?.bookingSnapshot ?? [] }),
    ),
    reconcilePaidBooking: vi.fn(() =>
      of({
        outcome: 'CONFIRMED',
        flowStateBefore: 'expired',
        flowStateAfter: 'confirmed',
        ticketCount: 2,
        refundId: '',
      }),
    ),
  };

  const outboxEvents: any[] = [];
  const findings = new Map<string, any>();
  const runs: any[] = [];

  const repo = {
    withReconcileAdvisoryLock: vi.fn(async (fn: () => Promise<any>) => {
      if (overrides?.lockAcquired === false) return { acquired: false };
      return { acquired: true, value: await fn() };
    }),
    createRun: vi.fn(async (run: any) => {
      runs.push(run);
      return run;
    }),
    completeRun: vi.fn(async (id: string, counts: any) => {
      const r = runs.find((x) => x.id === id);
      if (r) Object.assign(r, { status: 'completed', ...counts });
    }),
    abortRun: vi.fn(async (id: string, reason: string) => {
      const r = runs.find((x) => x.id === id);
      if (r) Object.assign(r, { status: 'aborted', failureReason: reason });
    }),
    recordFindingOrRepair: vi.fn(async (_ctx: any, input: any) => {
      const existing = findings.get(input.discrepancyKey);
      const nextStatus =
        input.action === 'repaired'
          ? 'repaired'
          : input.action === 'flagged'
            ? 'flagged'
            : 'open';
      const alreadyDone =
        existing &&
        ((input.action === 'repaired' && existing.status === 'repaired') ||
          (input.action === 'flagged' &&
            (existing.status === 'flagged' || existing.status === 'repaired')) ||
          (input.action === 'found' && existing !== undefined));
      findings.set(input.discrepancyKey, {
        ...existing,
        ...input,
        status: nextStatus,
      });
      return { isNewAction: !alreadyDone };
    }),
    getReport: vi.fn(async () => ({ runs, entries: [], findings: [...findings.values()] })),
  };

  const charges = {
    listForReconciliation: vi.fn(async () => overrides?.localCharges ?? []),
    ensureSucceededFromReconciliation: vi.fn(async (input: any) => {
      const existing = (overrides?.localCharges ?? []).find(
        (c) =>
          c.stripePaymentIntentId === input.stripePaymentIntentId ||
          c.bookingReference === input.bookingReference,
      );
      return {
        id: existing?.id ?? 'chg_recon_1',
        bookingReference: input.bookingReference,
        amountPiastres: input.amountPiastres,
        currency: input.currency,
        stripePaymentIntentId: input.stripePaymentIntentId,
        status: 'succeeded',
      };
    }),
    findByPaymentIntentId: vi.fn(),
  };

  const refunds = {
    listForReconciliation: vi.fn(async () => overrides?.localRefunds ?? []),
    markRefunded: vi.fn(async () => true),
    markChargeFullyRefunded: vi.fn(async () => {}),
    setCurrentAttempt: vi.fn(async () => {}),
  };

  const attempts = {
    findLatestByRefundIds: vi.fn(async () => overrides?.attempts ?? []),
    markDispatched: vi.fn(async () => true),
    markSubmitted: vi.fn(async () => true),
    markSucceeded: vi.fn(async () => true),
  };

  const unitOfWork = {
    withTransaction: vi.fn(async (fn: (ctx: any) => Promise<any>) => fn({})),
  };
  const outbox = {
    append: vi.fn(async (_ctx: any, env: any) => {
      outboxEvents.push(env);
    }),
  };

  const service = new StripeReconciliationService(
    stripe as never,
    bookingClient as never,
    repo as never,
    charges as never,
    refunds as never,
    attempts as never,
    unitOfWork as never,
    outbox as never,
    { lockRetryMs: 5, manualWaitTimeoutMs: 20 },
  );

  return {
    service,
    stripe,
    bookingClient,
    repo,
    charges,
    refunds,
    attempts,
    outboxEvents,
    runs,
  };
}

const OLD_UNIX = Math.floor((Date.now() - 180_000) / 1000);
const FRESH_UNIX = Math.floor((Date.now() - 3_000) / 1000);

describe('StripeReconciliationService (TDD)', () => {
  it('completes charged-without-tickets booking via booking.reconcilePaidBooking and audits + emits events', async () => {
    const h = makeHarness({
      stripeIntents: [
        {
          id: 'pi_1',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: OLD_UNIX,
          metadata: { bookingReference: 'book-1' },
        },
      ],
      localCharges: [
        {
          id: 'chg-1',
          bookingReference: 'book-1',
          amountPiastres: 10000,
          currency: 'EGP',
          status: 'started',
          stripePaymentIntentId: 'pi_1',
        },
      ],
      bookingSnapshot: [
        {
          bookingReference: 'book-1',
          accountId: 'acc-1',
          flowState: 'expired',
          status: 'EXPIRED',
          totalPiastres: 10000,
          currency: 'EGP',
          paymentReference: '',
          paymentSucceededAt: '',
          sagaStep: '',
          ticketCount: 0,
          activeTicketCount: 0,
          parked: false,
          parkedReason: '',
          createdAt: new Date(OLD_UNIX * 1000).toISOString(),
          updatedAt: new Date(OLD_UNIX * 1000).toISOString(),
          chargeCancelled: false,
        },
      ],
    });

    const result = await h.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
      correlationId: 'corr-1',
    });

    expect(result?.run.status).toBe('completed');
    expect(result?.run.findingsCount).toBe(1);
    expect(result?.run.repairsCount).toBe(1);
    expect(h.bookingClient.reconcilePaidBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingReference: 'book-1',
        paymentReference: 'chg-1',
        amountPiastres: 10000,
      }),
      expect.anything(),
      expect.anything(),
    );
    expect(h.outboxEvents.map((e) => e.type)).toEqual([
      EVENT_TYPES.reconciliationDiscrepancyFound,
      EVENT_TYPES.reconciliationDiscrepancyRepaired,
    ]);
  });

  it('ignores charges and refunds younger than the 60s grace period', async () => {
    const h = makeHarness({
      stripeIntents: [
        {
          id: 'pi_fresh',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: FRESH_UNIX,
          metadata: { bookingReference: 'book-fresh' },
        },
      ],
      bookingSnapshot: [
        {
          bookingReference: 'book-fresh',
          accountId: 'acc-1',
          flowState: 'awaiting_payment',
          status: 'PENDING',
          totalPiastres: 10000,
          currency: 'EGP',
          paymentReference: '',
          paymentSucceededAt: '',
          sagaStep: '',
          ticketCount: 0,
          activeTicketCount: 0,
          parked: false,
          parkedReason: '',
          createdAt: new Date(FRESH_UNIX * 1000).toISOString(),
          updatedAt: new Date(FRESH_UNIX * 1000).toISOString(),
          chargeCancelled: false,
        },
      ],
    });

    const result = await h.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
      correlationId: 'corr-fresh',
    });

    expect(result?.run.findingsCount).toBe(0);
    expect(result?.run.repairsCount).toBe(0);
    expect(h.bookingClient.reconcilePaidBooking).not.toHaveBeenCalled();
  });

  it('flags tickets-without-charge without voiding any ticket', async () => {
    const h = makeHarness({
      stripeIntents: [],
      bookingSnapshot: [
        {
          bookingReference: 'book-free-rider',
          accountId: 'acc-1',
          flowState: 'confirmed',
          status: 'CONFIRMED',
          totalPiastres: 12000,
          currency: 'EGP',
          paymentReference: '',
          paymentSucceededAt: '',
          sagaStep: 'confirmed',
          ticketCount: 1,
          activeTicketCount: 1,
          parked: false,
          parkedReason: '',
          createdAt: new Date(OLD_UNIX * 1000).toISOString(),
          updatedAt: new Date(OLD_UNIX * 1000).toISOString(),
          chargeCancelled: false,
        },
      ],
    });

    const result = await h.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
      correlationId: 'corr-twc',
    });

    expect(result?.run.findingsCount).toBe(1);
    expect(result?.run.repairsCount).toBe(0);
    expect(h.bookingClient.reconcilePaidBooking).not.toHaveBeenCalled();
    expect(h.outboxEvents[0].payload.category).toBe('TICKETS_WITHOUT_CHARGE');
  });

  it('re-issues a pending refund missing at Stripe with the original idempotency key', async () => {
    const h = makeHarness({
      stripeIntents: [
        {
          id: 'pi_paid',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: OLD_UNIX,
          metadata: { bookingReference: 'book-ref-1' },
        },
      ],
      localCharges: [
        {
          id: 'chg-ref-1',
          bookingReference: 'book-ref-1',
          amountPiastres: 10000,
          currency: 'EGP',
          status: 'succeeded',
          stripePaymentIntentId: 'pi_paid',
        },
      ],
      localRefunds: [
        {
          id: 'ref-1',
          chargeId: 'chg-ref-1',
          bookingReference: 'book-ref-1',
          scope: 'booking',
          source: 'booking_refund',
          ticketId: null,
          accountId: 'acc-1',
          amountPiastres: 10000,
          status: 'pending',
          requestKey: 'booking:book-ref-1:refund',
          currentAttemptId: 'att-1',
          createdAt: new Date(OLD_UNIX * 1000),
          updatedAt: new Date(OLD_UNIX * 1000),
        },
      ],
      attempts: [
        {
          id: 'att-1',
          refundId: 'ref-1',
          attemptNumber: 1,
          stripeIdempotencyKey: 'booking:book-ref-1:refund:1',
          stripeRefundId: null,
          firstSubmittedAt: new Date(OLD_UNIX * 1000),
        },
      ],
    });

    const result = await h.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
      correlationId: 'corr-missing-ref',
    });

    expect(h.stripe.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentIntentId: 'pi_paid',
        amountPiastres: 10000,
        idempotencyKey: 'booking:book-ref-1:refund:1',
      }),
    );
    expect(result?.run.repairsCount).toBe(1);
  });

  it('records Refunded with Stripe date when a refund webhook was lost, and flags manual dashboard refunds', async () => {
    const stripeCreatedUnix = Math.floor(
      Date.parse('2025-06-15T22:30:00Z') / 1000,
    ); // 2025-06-16 in Africa/Cairo!
    const h = makeHarness({
      stripeIntents: [
        {
          id: 'pi_lost',
          status: 'succeeded',
          amount: 8000,
          amount_received: 8000,
          currency: 'egp',
          created: OLD_UNIX,
          metadata: { bookingReference: 'book-lost' },
        },
      ],
      localCharges: [
        {
          id: 'chg-lost',
          bookingReference: 'book-lost',
          amountPiastres: 8000,
          currency: 'EGP',
          status: 'succeeded',
          stripePaymentIntentId: 'pi_lost',
        },
      ],
      stripeRefunds: [
        {
          id: 're_lost',
          payment_intent: 'pi_lost',
          amount: 8000,
          currency: 'egp',
          status: 'succeeded',
          created: stripeCreatedUnix,
          metadata: { refund_id: 'ref-lost', attempt_id: 'att-lost' },
        },
        {
          id: 're_manual',
          payment_intent: 'pi_other',
          amount: 5000,
          currency: 'egp',
          status: 'succeeded',
          created: OLD_UNIX,
          metadata: {},
        },
      ],
      localRefunds: [
        {
          id: 'ref-lost',
          chargeId: 'chg-lost',
          bookingReference: 'book-lost',
          scope: 'booking',
          source: 'booking_refund',
          ticketId: null,
          accountId: 'acc-1',
          amountPiastres: 8000,
          status: 'pending',
          requestKey: 'booking:book-lost:refund',
          currentAttemptId: 'att-lost',
          createdAt: new Date(OLD_UNIX * 1000),
          updatedAt: new Date(OLD_UNIX * 1000),
        },
      ],
      attempts: [
        {
          id: 'att-lost',
          refundId: 'ref-lost',
          attemptNumber: 1,
          stripeIdempotencyKey: 'booking:book-lost:refund:1',
          stripeRefundId: 're_lost',
          firstSubmittedAt: new Date(OLD_UNIX * 1000),
        },
      ],
    });

    const result = await h.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
      correlationId: 'corr-lost-manual',
    });

    expect(h.refunds.markRefunded).toHaveBeenCalledWith(
      expect.anything(),
      'ref-lost',
      'att-lost',
      expect.stringMatching(/^2025-06-1[56]$/),
    );
    expect(result?.run.findingsCount).toBe(2);
    expect(result?.run.repairsCount).toBe(1);
    expect(
      h.outboxEvents.some(
        (e) => e.payload?.category === 'UNMATCHED_STRIPE_REFUND',
      ),
    ).toBe(true);
  });

  it('aborts run with recorded reason and repairs nothing when Stripe or booking fails mid-fetch', async () => {
    const h = makeHarness({
      stripeIntents: [
        {
          id: 'pi_1',
          status: 'succeeded',
          amount: 10000,
          amount_received: 10000,
          currency: 'egp',
          created: OLD_UNIX,
          metadata: { bookingReference: 'book-1' },
        },
      ],
      throwBooking: new Error('booking gRPC UNAVAILABLE'),
    });

    const result = await h.service.runReconciliation({
      window: 'recent',
      actorType: 'job',
      correlationId: 'corr-abort',
    });

    expect(result?.run.status).toBe('aborted');
    expect(result?.run.failureReason).toContain('booking gRPC UNAVAILABLE');
    expect(h.bookingClient.reconcilePaidBooking).not.toHaveBeenCalled();
    expect(h.stripe.createRefund).not.toHaveBeenCalled();
  });

  it('rejects manual reconciliation run with CONFLICT when lock stays busy', async () => {
    const h = makeHarness({ lockAcquired: false });
    await expect(
      h.service.runReconciliation({
        window: 'recent',
        actorType: 'operator',
        actorAccountId: 'op-1',
        correlationId: 'corr-lock',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });
});
