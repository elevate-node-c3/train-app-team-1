import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@app/contracts';

import { CatalogSearchError } from '../../trips/catalog-search-error.js';
import { TripDisruptionService } from './trip-disruption.service.js';

describe('TripDisruptionService', () => {
  const now = new Date('2026-10-27T10:00:00.000Z');
  const actor = '66666666-6666-4666-8666-666666666666';

  function makeHarness(overrides?: {
    trip?: Record<string, unknown> | null;
    stops?: Array<Record<string, unknown>>;
    redisAvailable?: boolean;
  }) {
    const trip =
      overrides?.trip !== undefined
        ? overrides.trip
        : {
            tripId: 'trip-916',
            trainId: 'train-916',
            trainNumber: 916,
            serviceDate: '2026-10-27',
            status: 'published',
            cancellationId: null,
            cancelledAt: null,
            cancellationReason: null,
            delaySequence: 0,
          };
    const stops = overrides?.stops ?? [
      {
        id: 'stop-1',
        stationId: 'sta-cairo',
        stationNameEn: 'Cairo',
        stationNameAr: 'القاهرة',
        position: 1,
        arrivalAt: null,
        departureAt: new Date('2026-10-27T12:00:00.000Z'),
        arrivalDelayMinutes: 0,
        departureDelayMinutes: 0,
      },
      {
        id: 'stop-2',
        stationId: 'sta-banha',
        stationNameEn: 'Banha',
        stationNameAr: 'بنها',
        position: 2,
        arrivalAt: new Date('2026-10-27T12:40:00.000Z'),
        departureAt: new Date('2026-10-27T12:45:00.000Z'),
        arrivalDelayMinutes: 0,
        departureDelayMinutes: 0,
      },
      {
        id: 'stop-3',
        stationId: 'sta-alex',
        stationNameEn: 'Alexandria',
        stationNameAr: 'الإسكندرية',
        position: 3,
        arrivalAt: new Date('2026-10-27T14:30:00.000Z'),
        departureAt: null,
        arrivalDelayMinutes: 0,
        departureDelayMinutes: 0,
      },
    ];

    const outbox = { append: vi.fn().mockResolvedValue(undefined) };
    const audit = {
      append: vi.fn().mockImplementation(async (_ctx, e) => ({ id: e?.id ?? 'audit-1' })),
    };
    const requests = {
      find: vi.fn().mockResolvedValue(null),
      record: vi.fn().mockResolvedValue(undefined),
    };
    const repository = {
      lockTripByTarget: vi.fn().mockResolvedValue(trip),
      findTripCancellationSummary: vi.fn().mockResolvedValue(trip),
      loadStopsForUpdate: vi.fn().mockResolvedValue(stops),
      markTripCancelled: vi.fn().mockResolvedValue(undefined),
      applyStopDelay: vi.fn().mockResolvedValue(undefined),
      appendPendingInvalidation: vi.fn().mockResolvedValue(undefined),
      findUnappliedInvalidations: vi.fn().mockResolvedValue([]),
      markInvalidationApplied: vi.fn().mockResolvedValue(undefined),
    };
    const routeVersion = {
      incrementRouteVersionStrict: vi.fn().mockResolvedValue(2),
    };
    const tripStops = { invalidate: vi.fn().mockResolvedValue(undefined) };
    const cache = { increment: vi.fn().mockResolvedValue(2) };
    const redis = { isAvailable: () => overrides?.redisAvailable ?? true };
    const bookingClient = { getProgress: vi.fn().mockResolvedValue(null) };

    const service = new TripDisruptionService(
      repository as never,
      requests as never,
      audit as never,
      routeVersion as never,
      tripStops as never,
      { withTransaction: (fn: (ctx: object) => Promise<unknown>) => fn({}) } as never,
      outbox as never,
      { get: () => 'corr-1' } as never,
      bookingClient as never,
      cache as never,
      redis as never,
      () => now,
    );

    return { service, repository, outbox, audit, requests, bookingClient };
  }

  it('refuses cancelling after the trip has departed its first stop', async () => {
    const { service } = makeHarness({
      stops: [
        {
          id: 'stop-1',
          stationId: 'sta-cairo',
          stationNameEn: 'Cairo',
          stationNameAr: 'القاهرة',
          position: 1,
          arrivalAt: null,
          departureAt: new Date('2026-10-27T09:59:00.000Z'),
          arrivalDelayMinutes: 0,
          departureDelayMinutes: 0,
        },
      ],
    });

    await expect(
      service.cancelTrip(
        { tripId: 'trip-916', reason: 'track maintenance' },
        'key-1',
        actor,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.TRIP_ALREADY_DEPARTED });
  });

  it('returns existing cancellation safely on retry when trip is already cancelled', async () => {
    const { service, outbox, audit, bookingClient } = makeHarness({
      trip: {
        tripId: 'trip-916',
        trainId: 'train-916',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        status: 'cancelled',
        cancellationId: 'cancel-1',
        cancelledAt: new Date('2026-10-27T09:00:00.000Z'),
        cancellationReason: 'track maintenance',
        delaySequence: 0,
      },
    });
    bookingClient.getProgress.mockResolvedValueOnce({
      cancellationId: 'cancel-1',
      tripId: 'trip-916',
      status: 'FINISHED',
      totalTickets: 400,
      totalBookings: 150,
      voidedTickets: 400,
      refundedCount: 400,
      pendingCount: 0,
      failedCount: 0,
      notifiedBookings: 150,
      totalAffectedBookings: 150,
      seatsClosed: true,
      finished: true,
      reason: 'track maintenance',
      cancelledAt: '2026-10-27T09:00:00.000Z',
      finishedAt: '2026-10-27T09:02:00.000Z',
    });

    const res = await service.cancelTrip(
      { tripId: 'trip-916', reason: 'track maintenance' },
      'key-retry',
      actor,
    );

    expect(res.alreadyCancelled).toBe(true);
    expect(res.cancellationId).toBe('cancel-1');
    expect(res.progress.finished).toBe(true);
    expect(outbox.append).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('refuses delaying a cancelled trip or an arrived trip', async () => {
    const cancelled = makeHarness({
      trip: {
        tripId: 'trip-916',
        trainId: 'train-916',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        status: 'cancelled',
        cancellationId: 'cancel-1',
        cancelledAt: now,
        cancellationReason: 'maintenance',
        delaySequence: 0,
      },
    });

    await expect(
      cancelled.service.delayTrip(
        { tripId: 'trip-916', fromStationId: 'sta-banha', delayMinutes: 45 },
        'd-1',
        actor,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.TRIP_ALREADY_CANCELLED });

    const arrived = makeHarness({
      stops: [
        {
          id: 'stop-1',
          stationId: 'sta-cairo',
          stationNameEn: 'Cairo',
          stationNameAr: 'القاهرة',
          position: 1,
          arrivalAt: null,
          departureAt: new Date('2026-10-27T07:00:00.000Z'),
          arrivalDelayMinutes: 0,
          departureDelayMinutes: 0,
        },
        {
          id: 'stop-2',
          stationId: 'sta-alex',
          stationNameEn: 'Alexandria',
          stationNameAr: 'الإسكندرية',
          position: 2,
          arrivalAt: new Date('2026-10-27T09:30:00.000Z'),
          departureAt: null,
          arrivalDelayMinutes: 0,
          departureDelayMinutes: 0,
        },
      ],
    });

    await expect(
      arrived.service.delayTrip(
        { tripId: 'trip-916', fromStationId: 'sta-cairo', delayMinutes: 20 },
        'd-2',
        actor,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.TRIP_ALREADY_ARRIVED });
  });

  it('emits catalog.trip.cancelled with all ordered station pairs', async () => {
    const { service, outbox, audit, repository } = makeHarness();

    const res = await service.cancelTrip(
      { trainNumber: 916, serviceDate: '2026-10-27', reason: 'track maintenance' },
      'key-cancel-1',
      actor,
    );

    expect(res.alreadyCancelled).toBe(false);
    expect(repository.markTripCancelled).toHaveBeenCalledTimes(1);
    expect(audit.append).toHaveBeenCalledTimes(1);
    expect(outbox.append).toHaveBeenCalledTimes(1);
    const event = outbox.append.mock.calls[0][1];
    expect(event.type).toBe('catalog.trip.cancelled');
    expect(event.payload.orderedPairs).toHaveLength(3);
  });

  it('validates XOR target', async () => {
    const { service } = makeHarness();
    await expect(
      service.cancelTrip(
        { tripId: 'trip-916', trainNumber: 916, serviceDate: '2026-10-27', reason: 'x' },
        'k',
        actor,
      ),
    ).rejects.toBeInstanceOf(CatalogSearchError);
  });
});
