import { describe, expect, it, vi } from 'vitest';
import { ErrorCode, EVENT_TYPES } from '@app/contracts';
import { BookingFlowError } from '../booking-flow-error.js';
import { BookingReconciliationService } from './booking-reconciliation.service.js';
import { BookingSagaSweeperService } from './booking-saga-sweeper.service.js';

describe('BookingReconciliationService (TDD)', () => {
  it('returns ALREADY_CONFIRMED without re-running saga when draft is confirmed', async () => {
    const repository = {
      findById: vi.fn().mockResolvedValue({
        id: 'booking-1',
        flowState: 'confirmed',
        totalPiastres: 10000,
        ticketsIssuedAt: new Date(),
      }),
      findTickets: vi.fn().mockResolvedValue([{ id: 't1' }, { id: 't2' }]),
      beginConfirming: vi.fn(),
    };
    const confirmation = { run: vi.fn() };
    const service = new BookingReconciliationService(
      repository as never,
      confirmation as never,
    );

    const res = await service.reconcilePaidBooking({
      bookingReference: 'booking-1',
      paymentEventId: 'pi_1',
      paymentReference: 'pi_1',
      amountPiastres: 10000,
      currency: 'EGP',
      correlationId: 'corr-1',
    });

    expect(res).toEqual({
      outcome: 'ALREADY_CONFIRMED',
      flowStateBefore: 'confirmed',
      flowStateAfter: 'confirmed',
      ticketCount: 2,
      refundId: '',
    });
    expect(repository.beginConfirming).not.toHaveBeenCalled();
    expect(confirmation.run).not.toHaveBeenCalled();
  });

  it('completes an unconfirmed expired/awaiting booking via beginConfirming + confirmation steps', async () => {
    let flowState = 'expired';
    let sagaStep: string | null = null;
    const repository = {
      findById: vi.fn(async () => ({
        id: 'booking-2',
        flowState,
        sagaStep,
        totalPiastres: 15000,
        refundReference: null,
        parkedAt: null,
      })),
      unparkBookingDraft: vi.fn(),
      beginConfirming: vi.fn(async () => {
        flowState = 'confirming';
        sagaStep = 'payment_recorded';
        return true;
      }),
      findTickets: vi.fn(async () => [{ id: 't-10' }]),
    };
    const confirmation = {
      run: vi.fn(async () => {
        if (sagaStep === 'payment_recorded') {
          sagaStep = 'settled';
        } else if (sagaStep === 'settled') {
          flowState = 'confirmed';
          sagaStep = 'confirmed';
        }
      }),
    };
    const service = new BookingReconciliationService(
      repository as never,
      confirmation as never,
    );

    const res = await service.reconcilePaidBooking({
      bookingReference: 'booking-2',
      paymentEventId: 'stripe_reconcile:pi_2',
      paymentReference: 'pi_2',
      amountPiastres: 15000,
      currency: 'EGP',
      correlationId: 'corr-2',
    });

    expect(repository.beginConfirming).toHaveBeenCalledWith({
      bookingReference: 'booking-2',
      paymentEventId: 'stripe_reconcile:pi_2',
      paymentReference: 'pi_2',
      amountPiastres: 15000,
      currency: 'EGP',
    });
    expect(res).toEqual({
      outcome: 'CONFIRMED',
      flowStateBefore: 'expired',
      flowStateAfter: 'confirmed',
      ticketCount: 1,
      refundId: '',
    });
  });

  it('rejects amount mismatch with BookingFlowError CONFLICT', async () => {
    const repository = {
      findById: vi.fn().mockResolvedValue({
        id: 'booking-3',
        flowState: 'awaiting_payment',
        totalPiastres: 20000,
      }),
    };
    const service = new BookingReconciliationService(
      repository as never,
      { run: vi.fn() } as never,
    );

    await expect(
      service.reconcilePaidBooking({
        bookingReference: 'booking-3',
        paymentEventId: 'pi_3',
        paymentReference: 'pi_3',
        amountPiastres: 15000,
        currency: 'EGP',
        correlationId: 'corr-3',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });
});

describe('BookingSagaSweeperService (TDD)', () => {
  it('skips scheduled sweep silently when advisory lock is held', async () => {
    const repository = {
      withSweepAdvisoryLock: vi.fn().mockResolvedValue({ acquired: false }),
    };
    const sweeper = new BookingSagaSweeperService(
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { withTransaction: vi.fn() } as never,
      { append: vi.fn() } as never,
    );

    const result = await sweeper.sweepScheduled();
    expect(result).toBeNull();
  });

  it('throws CONFLICT after retry timeout when manual sweep cannot acquire advisory lock', async () => {
    const repository = {
      withSweepAdvisoryLock: vi.fn().mockResolvedValue({ acquired: false }),
    };
    const sweeper = new BookingSagaSweeperService(
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { withTransaction: vi.fn() } as never,
      { append: vi.fn() } as never,
      { lockRetryMs: 5, manualWaitTimeoutMs: 25 },
    );

    await expect(
      sweeper.sweepManual({ actorAccountId: 'op-1', correlationId: 'c-1' }),
    ).rejects.toBeInstanceOf(BookingFlowError);
  });

  it('parks confirming draft after max attempts without mutating flow_state and audits + emits event', async () => {
    const appended: unknown[] = [];
    const repository = {
      withSweepAdvisoryLock: vi.fn(async (fn: () => Promise<unknown>) => ({
        acquired: true,
        value: await fn(),
      })),
      expireOverdueFlows: vi.fn().mockResolvedValue([]),
      findOverdueActiveFlows: vi.fn().mockResolvedValue([
        {
          id: 'b-park',
          flowState: 'confirming',
          sagaStep: 'payment_recorded',
          sagaAttempts: 12,
          resumeAttempts: 0,
          compensationAttempts: 0,
          compensationLastError: 'inventory offline',
          parkedAt: null,
        },
      ]),
      parkBookingDraft: vi.fn().mockResolvedValue(true),
      recordSweepAudit: vi.fn().mockResolvedValue(undefined),
      unparkBookingDraft: vi.fn(),
    };
    const disruptionRepo = {
      findOverdueCancellationRuns: vi.fn().mockResolvedValue([]),
    };
    const outbox = {
      append: vi.fn(async (_ctx: unknown, env: unknown) => {
        appended.push(env);
      }),
    };
    const unitOfWork = {
      withTransaction: vi.fn(async (fn: (ctx: unknown) => Promise<unknown>) =>
        fn({}),
      ),
    };
    const sweeper = new BookingSagaSweeperService(
      repository as never,
      disruptionRepo as never,
      { compensate: vi.fn(), advance: vi.fn(), startPayment: vi.fn() } as never,
      { run: vi.fn() } as never,
      { driveCancellationRun: vi.fn() } as never,
      unitOfWork as never,
      outbox as never,
    );

    const res = await sweeper.sweepScheduled();

    expect(res?.parkedCount).toBe(1);
    expect(repository.parkBookingDraft).toHaveBeenCalledWith(
      'b-park',
      expect.stringContaining('inventory offline'),
    );
    expect(repository.recordSweepAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        targetType: 'booking_draft',
        targetId: 'b-park',
        action: 'parked',
        flowStateBefore: 'confirming',
        flowStateAfter: 'confirming',
        actorType: 'job',
      }),
    );
    expect(appended).toHaveLength(1);
    expect((appended[0] as { type: string }).type).toBe(
      EVENT_TYPES.bookingSagaSwept,
    );
  });

  it('unparks a parked draft on operator command and emits unparked audit', async () => {
    const appended: unknown[] = [];
    const repository = {
      unparkBookingDraft: vi.fn().mockResolvedValue({
        id: 'b-park',
        flowState: 'confirming',
        sagaStep: 'payment_recorded',
        parkedReason: 'old error',
      }),
      recordSweepAudit: vi.fn().mockResolvedValue(undefined),
    };
    const outbox = {
      append: vi.fn(async (_ctx: unknown, env: unknown) => appended.push(env)),
    };
    const unitOfWork = {
      withTransaction: vi.fn(async (fn: (ctx: unknown) => Promise<unknown>) =>
        fn({}),
      ),
    };
    const sweeper = new BookingSagaSweeperService(
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      unitOfWork as never,
      outbox as never,
    );

    const res = await sweeper.unpark(
      { targetId: 'b-park', targetType: 'booking_draft', actorAccountId: 'op-7' },
      'corr-unpark',
    );

    expect(res).toEqual({
      targetType: 'booking_draft',
      targetId: 'b-park',
      status: 'unparked',
      flowState: 'confirming',
    });
    expect(repository.recordSweepAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'unparked',
        actorType: 'operator',
        actorAccountId: 'op-7',
      }),
    );
    expect((appended[0] as { type: string }).type).toBe(
      EVENT_TYPES.bookingSagaSwept,
    );
  });
});
