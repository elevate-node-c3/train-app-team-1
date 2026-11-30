import { describe, expect, it, vi } from 'vitest';
import {
  BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
  ErrorCode,
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
  TRIP_DELAY_COUNTED_EVENT_TYPE,
} from '@app/contracts';

import { BookingFlowError } from '../booking-flow-error.js';
import { TripDisruptionService } from './trip-disruption.service.js';

function makeRun(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    cancellation_id: 'cancel-1',
    trip_id: 'trip-1',
    audit_id: 'audit-1',
    train_number: 916,
    service_date: '2026-10-27',
    reason: 'track maintenance',
    cancelled_at: new Date('2026-10-27T08:00:00Z'),
    status: 'discovering' as const,
    total_tickets: null,
    total_bookings: null,
    voided_tickets: 0,
    refunded_count: 0,
    failed_count: 0,
    notified_bookings: 0,
    total_affected_bookings: null,
    seats_closed: false,
    finished_at: null,
    ...overrides,
  };
}

describe('TripDisruptionService', () => {
  it('discovers 0-ticket cancellation and emits TripCancellationFinished immediately', async () => {
    const outbox: { append: ReturnType<typeof vi.fn> } = {
      append: vi.fn().mockResolvedValue(undefined),
    };
    const repo = {
      recordTripCancelled: vi.fn().mockResolvedValue({
        inserted: true,
        run: makeRun({ status: 'discovering' }),
      }),
      findProgress: vi.fn().mockResolvedValue({
        cancellationId: 'cancel-1',
        tripId: 'trip-1',
        status: 'discovering',
      }),
      discoverTargets: vi.fn().mockResolvedValue({
        run: makeRun({
          status: 'finished',
          total_tickets: 0,
          total_bookings: 0,
          finished_at: new Date('2026-10-27T08:00:01Z'),
        }),
        justFinished: true,
      }),
    };
    const flowRepo = {
      abortDraftsForCancelledTrip: vi.fn().mockResolvedValue({
        failedPrePaymentIds: ['draft-pre-1'],
        refundedConfirmingIds: [],
      }),
    };
    const bookingFlow = {
      compensate: vi.fn().mockResolvedValue(undefined),
    };
    const uow = {
      withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => fn({}),
    };

    const service = new TripDisruptionService(
      repo as never,
      flowRepo as never,
      bookingFlow as never,
      uow as never,
      outbox as never,
    );

    await service.handleTripCancelled(
      {
        cancellationId: 'cancel-1',
        auditId: 'audit-1',
        tripId: 'trip-1',
        trainId: 'train-1',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        reason: 'track maintenance',
        cancelledAt: '2026-10-27T08:00:00Z',
        orderedPairs: [],
      },
      'corr-1',
    );

    expect(bookingFlow.compensate).toHaveBeenCalledWith('draft-pre-1');
    expect(outbox.append).toHaveBeenCalledTimes(1);
    expect(outbox.append.mock.calls[0][1].type).toBe(
      TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
    );
  });

  it('voids bookings in chunks and emits one BookingVoided event per affected booking', async () => {
    const outbox = { append: vi.fn().mockResolvedValue(undefined) };
    const repo = {
      recordTripCancelled: vi.fn().mockResolvedValue({
        inserted: true,
        run: makeRun({ status: 'discovering' }),
      }),
      findProgress: vi
        .fn()
        .mockResolvedValueOnce({
          cancellationId: 'cancel-1',
          tripId: 'trip-1',
          status: 'discovering',
        })
        .mockResolvedValueOnce({
          cancellationId: 'cancel-1',
          tripId: 'trip-1',
          status: 'voiding',
        }),
      discoverTargets: vi.fn().mockResolvedValue({
        run: makeRun({
          status: 'voiding',
          total_tickets: 3,
          total_bookings: 1,
        }),
        justFinished: false,
      }),
      processNextVoidChunk: vi.fn().mockResolvedValue({
        run: makeRun({
          status: 'awaiting_refunds',
          total_tickets: 3,
          total_bookings: 1,
          voided_tickets: 3,
        }),
        voidedPayloads: [
          {
            cancellationId: 'cancel-1',
            tripId: 'trip-1',
            trainNumber: 916,
            serviceDate: '2026-10-27',
            bookingReference: 'booking-1',
            bookingCode: 'ABC123',
            accountId: 'acc-1',
            paymentReference: 'pi_1',
            reason: 'track maintenance',
            isRoundTrip: false,
            otherLegValid: false,
            tickets: [],
            totalRefundPiastres: 21026,
          },
        ],
        moreRemaining: false,
        justFinished: false,
      }),
    };
    const flowRepo = {
      abortDraftsForCancelledTrip: vi.fn().mockResolvedValue({
        failedPrePaymentIds: [],
        refundedConfirmingIds: [],
      }),
    };
    const bookingFlow = { compensate: vi.fn() };
    const uow = {
      withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => fn({}),
    };

    const service = new TripDisruptionService(
      repo as never,
      flowRepo as never,
      bookingFlow as never,
      uow as never,
      outbox as never,
    );

    await service.handleTripCancelled(
      {
        cancellationId: 'cancel-1',
        auditId: 'audit-1',
        tripId: 'trip-1',
        trainId: 'train-1',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        reason: 'track maintenance',
        cancelledAt: '2026-10-27T08:00:00Z',
        orderedPairs: [],
      },
      'corr-1',
    );

    expect(outbox.append).toHaveBeenCalledTimes(1);
    expect(outbox.append.mock.calls[0][1].type).toBe(
      TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
    );
  });

  it('emits TripCancellationFinished when refund outcomes complete all voided tickets', async () => {
    const outbox = { append: vi.fn().mockResolvedValue(undefined) };
    const repo = {
      syncRefundProgress: vi.fn().mockResolvedValue({
        run: makeRun({
          status: 'finished',
          total_tickets: 400,
          total_bookings: 150,
          voided_tickets: 400,
          refunded_count: 398,
          failed_count: 2,
          notified_bookings: 0,
          finished_at: new Date('2026-10-27T08:05:00Z'),
        }),
        justFinished: true,
      }),
    };
    const uow = {
      withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => fn({}),
    };

    const service = new TripDisruptionService(
      repo as never,
      {} as never,
      {} as never,
      uow as never,
      outbox as never,
    );

    await service.onTicketRefundSettled('cancel-1', 'corr-1');

    expect(outbox.append).toHaveBeenCalledTimes(1);
    expect(outbox.append.mock.calls[0][1].type).toBe(
      TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
    );
    expect(outbox.append.mock.calls[0][1].payload.refundedCount).toBe(398);
    expect(outbox.append.mock.calls[0][1].payload.failedCount).toBe(2);
  });

  it('emits affected-booking delay events and audit count on trip delay', async () => {
    const outbox = { append: vi.fn().mockResolvedValue(undefined) };
    const repo = {
      applyTripDelay: vi.fn().mockResolvedValue({
        alreadyApplied: false,
        ticketsAffected: 2,
        affectedBookings: [
          {
            tripId: 'trip-1',
            trainNumber: 916,
            serviceDate: '2026-10-27',
            delaySequence: 2,
            bookingReference: 'b-1',
            bookingCode: 'XYZ987',
            accountId: 'acc-1',
            deltaMinutes: 20,
            reason: 'signal fault',
            tickets: [],
          },
        ],
      }),
    };
    const uow = {
      withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => fn({}),
    };

    const service = new TripDisruptionService(
      repo as never,
      {} as never,
      {} as never,
      uow as never,
      outbox as never,
    );

    await service.handleTripDelayed(
      {
        delayId: 'delay-2',
        auditId: 'audit-2',
        tripId: 'trip-1',
        trainId: 'train-1',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        delaySequence: 2,
        fromStationId: 'banha',
        fromPosition: 2,
        deltaMinutes: 20,
        cumulativeDelayAtStopMinutes: 65,
        reason: 'signal fault',
        delayedAt: '2026-10-27T09:00:00Z',
        orderedPairs: [],
        affectedStops: [],
      },
      'corr-2',
    );

    expect(outbox.append).toHaveBeenCalledTimes(2);
    expect(outbox.append.mock.calls[0][1].type).toBe(
      BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
    );
    expect(outbox.append.mock.calls[1][1].type).toBe(
      TRIP_DELAY_COUNTED_EVENT_TYPE,
    );
    expect(outbox.append.mock.calls[1][1].payload.ticketsAffected).toBe(2);
  });

  it('throws RESOURCE_NOT_FOUND when progress does not exist', async () => {
    const repo = { findProgress: vi.fn().mockResolvedValue(null) };
    const service = new TripDisruptionService(
      repo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.getCancellationProgress({ tripId: 'missing' }),
    ).rejects.toThrowError(new BookingFlowError(ErrorCode.RESOURCE_NOT_FOUND));
  });
});

