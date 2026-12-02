import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { CacheAsideService, RedisClientService } from '@app/common';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { ClsService } from 'nestjs-cls';
import { CORRELATION_ID_KEY } from '@app/common';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import {
  civilDateTimeOf,
  ErrorCode,
  type BookingTripCancellationProgress,
  type CancelTripRequest,
  type CancelTripResponse,
  type DelayedTripStopInfo,
  type DelayTripRequest,
  type DelayTripResponse,
  type GetTripCancellationRequest,
  type StationPairV1,
  type TripCancellationProgress,
  type TripCancellationProgressResponse,
  type TripOperationalStateResponse,
} from '@app/contracts';

import { RouteVersionService } from '../../cache/route-version.service.js';
import { availabilityVersionCacheKey } from '../../trips/services/seat-availability.service.js';
import { TripStopsService } from '../../trips/services/trip-stops.service.js';
import { CatalogSearchError } from '../../trips/catalog-search-error.js';
import { OperationsAuditEntity } from '../entities/operations-audit.entity.js';
import {
  OperationsRequestRepository,
  fingerprintOf,
} from '../repositories/operations-request.repository.js';
import {
  TripDisruptionRepository,
  type LockedDatedTripRow,
  type LockedTripStopRow,
} from '../repositories/trip-disruption.repository.js';
import { BookingCancellationClient } from '../booking-cancellation.grpc.client.js';
import {
  buildTripCancelled,
  buildTripDelayed,
} from '../trip-disruption-events.factory.js';
import { OperationsAuditService } from './operations-audit.service.js';

const CACHE_FLUSH_INTERVAL_MS = 5_000;
const MAX_DELAY_MINUTES = 1440;

function orderedStationPairs(stops: readonly LockedTripStopRow[]): StationPairV1[] {
  const pairs: StationPairV1[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < stops.length; i += 1) {
    for (let j = i + 1; j < stops.length; j += 1) {
      const originStationId = stops[i].stationId;
      const destinationStationId = stops[j].stationId;
      if (originStationId === destinationStationId) continue;
      const key = `${originStationId}:${destinationStationId}`;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push({ originStationId, destinationStationId });
      }
    }
  }
  return pairs;
}

function addMinutes(date: Date | null, minutes: number): Date | null {
  if (!date) return null;
  return new Date(date.getTime() + minutes * 60_000);
}

function stopToWire(stop: LockedTripStopRow): DelayedTripStopInfo {
  const effectiveArrival = addMinutes(stop.arrivalAt, stop.arrivalDelayMinutes);
  const effectiveDeparture = addMinutes(
    stop.departureAt,
    stop.departureDelayMinutes,
  );
  return {
    stationId: stop.stationId,
    name: { en: stop.stationNameEn, ar: stop.stationNameAr },
    position: stop.position,
    scheduledArrival: stop.arrivalAt ? civilDateTimeOf(stop.arrivalAt) : undefined,
    scheduledDeparture: stop.departureAt
      ? civilDateTimeOf(stop.departureAt)
      : undefined,
    effectiveArrival: effectiveArrival
      ? civilDateTimeOf(effectiveArrival)
      : undefined,
    effectiveDeparture: effectiveDeparture
      ? civilDateTimeOf(effectiveDeparture)
      : undefined,
    arrivalDelayMinutes: stop.arrivalDelayMinutes,
    departureDelayMinutes: stop.departureDelayMinutes,
  };
}

function fallbackProgress(
  trip: LockedDatedTripRow,
): TripCancellationProgress {
  return {
    cancellationId: trip.cancellationId ?? '',
    tripId: trip.tripId,
    status: 'DISCOVERING',
    voidedTickets: 0,
    refundedCount: 0,
    pendingCount: 0,
    failedCount: 0,
    notifiedBookings: 0,
    seatsClosed: false,
    finished: false,
    reason: trip.cancellationReason ?? '',
    cancelledAt: trip.cancelledAt?.toISOString() ?? new Date().toISOString(),
  };
}

function mapBookingProgress(
  p: BookingTripCancellationProgress,
): TripCancellationProgress {
  return {
    cancellationId: p.cancellationId,
    tripId: p.tripId,
    status: p.status,
    totalTickets: p.totalTickets,
    totalBookings: p.totalBookings,
    voidedTickets: p.voidedTickets,
    refundedCount: p.refundedCount,
    pendingCount: p.pendingCount,
    failedCount: p.failedCount,
    notifiedBookings: p.notifiedBookings,
    totalAffectedBookings: p.totalAffectedBookings,
    seatsClosed: p.seatsClosed,
    finished: p.finished,
    reason: p.reason,
    cancelledAt: p.cancelledAt,
    finishedAt: p.finishedAt,
  };
}

@Injectable()
export class TripDisruptionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TripDisruptionService.name);
  private flushTimer?: NodeJS.Timeout;

  constructor(
    private readonly repository: TripDisruptionRepository,
    private readonly requests: OperationsRequestRepository,
    private readonly audit: OperationsAuditService,
    private readonly routeVersion: RouteVersionService,
    private readonly tripStops: TripStopsService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
    private readonly cls: ClsService,
    @Optional() private readonly bookingClient?: BookingCancellationClient,
    @Optional() private readonly cache?: CacheAsideService,
    @Optional() private readonly redis?: RedisClientService,
    @Optional() private readonly now: () => Date = () => new Date(),
  ) {}

  onModuleInit(): void {
    this.flushTimer = setInterval(() => {
      void this.flushPendingInvalidations();
    }, CACHE_FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  async cancelTrip(
    request: CancelTripRequest,
    idempotencyKey: string,
    actorAccountId: string,
  ): Promise<CancelTripResponse> {
    this.validateTarget(request);
    const reason = (request.reason ?? '').trim();
    if (reason.length === 0 || reason.length > 500) {
      throw new CatalogSearchError(ErrorCode.VALIDATION_ERROR, [
        {
          field: 'reason',
          rejectedValue: request.reason,
          issueKey: 'ISSUE_REQUIRED',
        },
      ]);
    }

    const scopeKey = `trip-cancel:${idempotencyKey}`;
    const fingerprint = fingerprintOf({
      tripId: request.tripId ?? null,
      trainNumber: request.trainNumber ?? null,
      serviceDate: request.serviceDate ?? null,
      reason,
    });

    const replay = await this.requests.find(scopeKey);
    if (replay) {
      if (replay.fingerprint !== fingerprint) {
        throw new CatalogSearchError(ErrorCode.CONFLICT, [
          {
            field: 'Idempotency-Key',
            rejectedValue: idempotencyKey,
            issueKey: 'ISSUE_IDEMPOTENCY_KEY_REUSED',
          },
        ]);
      }
      const saved = JSON.parse(replay.responseJson) as CancelTripResponse;
      const live = await this.bookingClient?.getProgress({
        cancellationId: saved.cancellationId,
      });
      return {
        ...saved,
        progress: live ? mapBookingProgress(live) : saved.progress,
      };
    }

    const correlationId = this.cls.get<string>(CORRELATION_ID_KEY) ?? randomUUID();
    const now = this.now();

    const outcome = await this.unitOfWork.withTransaction(async (ctx) => {
      const trip = await this.repository.lockTripByTarget(ctx, request);
      if (!trip) {
        throw new CatalogSearchError(ErrorCode.RESOURCE_NOT_FOUND, [
          {
            field: 'tripId',
            rejectedValue: request.tripId ?? request.trainNumber,
            issueKey: 'ISSUE_TRIP_NOT_FOUND',
          },
        ]);
      }

      if (trip.status === 'cancelled' && trip.cancellationId) {
        return {
          alreadyCancelled: true as const,
          trip,
          response: null as CancelTripResponse | null,
        };
      }

      if (trip.status !== 'published') {
        throw new CatalogSearchError(ErrorCode.CONFLICT, [
          {
            field: 'tripId',
            rejectedValue: trip.tripId,
            issueKey: 'ISSUE_TRIP_NOT_PUBLISHED',
          },
        ]);
      }

      const stops = await this.repository.loadStopsForUpdate(ctx, trip.tripId);
      const firstStop = stops[0];
      const effectiveFirstDeparture = firstStop
        ? addMinutes(firstStop.departureAt, firstStop.departureDelayMinutes)
        : null;
      if (
        !effectiveFirstDeparture ||
        effectiveFirstDeparture.getTime() <= now.getTime()
      ) {
        throw new CatalogSearchError(ErrorCode.TRIP_ALREADY_DEPARTED, [
          {
            field: 'tripId',
            rejectedValue: trip.tripId,
            issueKey: 'ISSUE_TRIP_ALREADY_DEPARTED',
          },
        ]);
      }

      const cancellationId = randomUUID();
      const draftAuditId = randomUUID();
      const pairs = orderedStationPairs(stops);

      await this.repository.markTripCancelled(ctx, {
        tripId: trip.tripId,
        cancellationId,
        cancelledBy: actorAccountId,
        reason,
        cancelledAt: now,
      });

      const auditEntry = new OperationsAuditEntity();
      auditEntry.id = draftAuditId;
      auditEntry.action = 'trip.cancelled';
      auditEntry.actorAccountId = actorAccountId;
      auditEntry.trainId = trip.trainId;
      auditEntry.before = {
        tripId: trip.tripId,
        trainNumber: trip.trainNumber,
        serviceDate: trip.serviceDate,
        status: trip.status,
      };
      auditEntry.after = {
        tripId: trip.tripId,
        trainNumber: trip.trainNumber,
        serviceDate: trip.serviceDate,
        status: 'cancelled',
        cancellationId,
        reason,
      };
      auditEntry.ticketsAffected = 0;
      auditEntry.correlationId = correlationId;
      auditEntry.occurredAt = now;
      const savedAudit = await this.audit.append(ctx, auditEntry);
      const auditId = savedAudit?.id ?? draftAuditId;

      await this.outbox.append(
        ctx,
        buildTripCancelled({
          eventId: randomUUID(),
          correlationId,
          occurredAt: now,
          payload: {
            cancellationId,
            auditId,
            tripId: trip.tripId,
            trainId: trip.trainId,
            trainNumber: trip.trainNumber,
            serviceDate: trip.serviceDate,
            reason,
            cancelledAt: now.toISOString(),
            orderedPairs: pairs,
          },
        }),
      );

      await this.repository.appendPendingInvalidation(
        ctx,
        randomUUID(),
        'trip.cancelled',
        trip.tripId,
        pairs,
      );

      const response: CancelTripResponse = {
        cancellationId,
        tripId: trip.tripId,
        trainNumber: trip.trainNumber,
        serviceDate: trip.serviceDate,
        reason,
        alreadyCancelled: false,
        progress: {
          cancellationId,
          tripId: trip.tripId,
          status: 'DISCOVERING',
          voidedTickets: 0,
          refundedCount: 0,
          pendingCount: 0,
          failedCount: 0,
          notifiedBookings: 0,
          seatsClosed: false,
          finished: false,
          reason,
          cancelledAt: now.toISOString(),
        },
      };

      await this.requests.record(ctx, {
        idempotencyKey: scopeKey,
        fingerprint,
        responseJson: JSON.stringify(response),
      });

      return { alreadyCancelled: false as const, trip, response };
    });

    if (outcome.alreadyCancelled) {
      const live = await this.bookingClient?.getProgress({
        cancellationId: outcome.trip.cancellationId!,
      });
      return {
        cancellationId: outcome.trip.cancellationId!,
        tripId: outcome.trip.tripId,
        trainNumber: outcome.trip.trainNumber,
        serviceDate: outcome.trip.serviceDate,
        reason: outcome.trip.cancellationReason ?? reason,
        alreadyCancelled: true,
        progress: live
          ? mapBookingProgress(live)
          : fallbackProgress(outcome.trip),
      };
    }

    await this.flushPendingInvalidations();
    return outcome.response!;
  }

  async getTripCancellation(
    request: GetTripCancellationRequest,
  ): Promise<TripCancellationProgressResponse> {
    if (!request.tripId && !request.cancellationId) {
      throw new CatalogSearchError(ErrorCode.VALIDATION_ERROR, [
        { field: 'tripId', rejectedValue: undefined, issueKey: 'ISSUE_REQUIRED' },
      ]);
    }
    const trip = await this.repository.findTripCancellationSummary(request);
    if (!trip || trip.status !== 'cancelled' || !trip.cancellationId) {
      throw new CatalogSearchError(ErrorCode.RESOURCE_NOT_FOUND, [
        {
          field: request.tripId ? 'tripId' : 'cancellationId',
          rejectedValue: request.tripId ?? request.cancellationId,
          issueKey: 'ISSUE_TRIP_CANCELLATION_NOT_FOUND',
        },
      ]);
    }

    const live = await this.bookingClient?.getProgress({
      tripId: trip.tripId,
      cancellationId: trip.cancellationId,
    });
    return {
      progress: live ? mapBookingProgress(live) : fallbackProgress(trip),
    };
  }

  async delayTrip(
    request: DelayTripRequest,
    idempotencyKey: string,
    actorAccountId: string,
  ): Promise<DelayTripResponse> {
    this.validateTarget(request);
    if (
      !Number.isInteger(request.delayMinutes) ||
      request.delayMinutes < 1 ||
      request.delayMinutes > MAX_DELAY_MINUTES
    ) {
      throw new CatalogSearchError(ErrorCode.VALIDATION_ERROR, [
        {
          field: 'delayMinutes',
          rejectedValue: request.delayMinutes,
          issueKey: 'ISSUE_BELOW_MINIMUM',
        },
      ]);
    }

    const scopeKey = `trip-delay:${idempotencyKey}`;
    const reason = (request.reason ?? '').trim();
    const fingerprint = fingerprintOf({
      tripId: request.tripId ?? null,
      trainNumber: request.trainNumber ?? null,
      serviceDate: request.serviceDate ?? null,
      fromStationId: request.fromStationId,
      delayMinutes: request.delayMinutes,
      reason,
    });

    const replay = await this.requests.find(scopeKey);
    if (replay) {
      if (replay.fingerprint !== fingerprint) {
        throw new CatalogSearchError(ErrorCode.CONFLICT, [
          {
            field: 'Idempotency-Key',
            rejectedValue: idempotencyKey,
            issueKey: 'ISSUE_IDEMPOTENCY_KEY_REUSED',
          },
        ]);
      }
      return JSON.parse(replay.responseJson) as DelayTripResponse;
    }

    const correlationId = this.cls.get<string>(CORRELATION_ID_KEY) ?? randomUUID();
    const now = this.now();

    const response = await this.unitOfWork.withTransaction(async (ctx) => {
      const trip = await this.repository.lockTripByTarget(ctx, request);
      if (!trip) {
        throw new CatalogSearchError(ErrorCode.RESOURCE_NOT_FOUND, [
          {
            field: 'tripId',
            rejectedValue: request.tripId ?? request.trainNumber,
            issueKey: 'ISSUE_TRIP_NOT_FOUND',
          },
        ]);
      }
      if (trip.status === 'cancelled') {
        throw new CatalogSearchError(ErrorCode.TRIP_ALREADY_CANCELLED, [
          {
            field: 'tripId',
            rejectedValue: trip.tripId,
            issueKey: 'ISSUE_TRIP_ALREADY_CANCELLED',
          },
        ]);
      }
      if (trip.status !== 'published') {
        throw new CatalogSearchError(ErrorCode.CONFLICT, [
          {
            field: 'tripId',
            rejectedValue: trip.tripId,
            issueKey: 'ISSUE_TRIP_NOT_PUBLISHED',
          },
        ]);
      }

      const stops = await this.repository.loadStopsForUpdate(ctx, trip.tripId);
      const lastStop = stops[stops.length - 1];
      const effectiveLastArrival = lastStop
        ? addMinutes(lastStop.arrivalAt, lastStop.arrivalDelayMinutes)
        : null;
      if (
        !effectiveLastArrival ||
        effectiveLastArrival.getTime() <= now.getTime()
      ) {
        throw new CatalogSearchError(ErrorCode.TRIP_ALREADY_ARRIVED, [
          {
            field: 'tripId',
            rejectedValue: trip.tripId,
            issueKey: 'ISSUE_TRIP_ALREADY_ARRIVED',
          },
        ]);
      }

      const targetStop = stops.find(
        (stop) =>
          stop.stationId === request.fromStationId && stop.departureAt !== null,
      );
      if (!targetStop) {
        throw new CatalogSearchError(ErrorCode.RESOURCE_NOT_FOUND, [
          {
            field: 'fromStationId',
            rejectedValue: request.fromStationId,
            issueKey: 'ISSUE_STATION_NOT_FOUND',
          },
        ]);
      }

      const nextDelaySequence = trip.delaySequence + 1;
      await this.repository.applyStopDelay(ctx, {
        tripId: trip.tripId,
        fromPosition: targetStop.position,
        deltaMinutes: request.delayMinutes,
        nextDelaySequence,
      });

      const updatedStops = await this.repository.loadStopsForUpdate(
        ctx,
        trip.tripId,
      );
      const updatedTargetStop = updatedStops.find(
        (s) => s.id === targetStop.id,
      )!;
      const delayId = randomUUID();
      const draftAuditId = randomUUID();
      const pairs = orderedStationPairs(updatedStops);

      const auditEntry = new OperationsAuditEntity();
      auditEntry.id = draftAuditId;
      auditEntry.action = 'trip.delayed';
      auditEntry.actorAccountId = actorAccountId;
      auditEntry.trainId = trip.trainId;
      auditEntry.before = {
        tripId: trip.tripId,
        trainNumber: trip.trainNumber,
        serviceDate: trip.serviceDate,
        delaySequence: trip.delaySequence,
        fromStationId: request.fromStationId,
        previousDelayAtStopMinutes: targetStop.departureDelayMinutes,
      };
      auditEntry.after = {
        tripId: trip.tripId,
        trainNumber: trip.trainNumber,
        serviceDate: trip.serviceDate,
        delaySequence: nextDelaySequence,
        fromStationId: request.fromStationId,
        appliedDelayMinutes: request.delayMinutes,
        cumulativeDelayAtStopMinutes: updatedTargetStop.departureDelayMinutes,
        reason,
      };
      auditEntry.ticketsAffected = 0;
      auditEntry.correlationId = correlationId;
      auditEntry.occurredAt = now;
      const savedAudit = await this.audit.append(ctx, auditEntry);
      const auditId = savedAudit?.id ?? draftAuditId;

      await this.outbox.append(
        ctx,
        buildTripDelayed({
          eventId: randomUUID(),
          correlationId,
          occurredAt: now,
          payload: {
            delayId,
            auditId,
            tripId: trip.tripId,
            trainId: trip.trainId,
            trainNumber: trip.trainNumber,
            serviceDate: trip.serviceDate,
            delaySequence: nextDelaySequence,
            fromStationId: request.fromStationId,
            fromPosition: targetStop.position,
            deltaMinutes: request.delayMinutes,
            cumulativeDelayAtStopMinutes:
              updatedTargetStop.departureDelayMinutes,
            reason,
            delayedAt: now.toISOString(),
            orderedPairs: pairs,
            affectedStops: updatedStops
              .filter((s) => s.position >= targetStop.position)
              .map((s) => ({
                stationId: s.stationId,
                position: s.position,
                arrivalDelayMinutes: s.arrivalDelayMinutes,
                departureDelayMinutes: s.departureDelayMinutes,
                scheduledArrivalAt: s.arrivalAt?.toISOString() ?? null,
                scheduledDepartureAt: s.departureAt?.toISOString() ?? null,
                effectiveArrivalAt:
                  addMinutes(s.arrivalAt, s.arrivalDelayMinutes)?.toISOString() ??
                  null,
                effectiveDepartureAt:
                  addMinutes(
                    s.departureAt,
                    s.departureDelayMinutes,
                  )?.toISOString() ?? null,
              })),
          },
        }),
      );

      await this.repository.appendPendingInvalidation(
        ctx,
        randomUUID(),
        'trip.delayed',
        trip.tripId,
        pairs,
      );

      const res: DelayTripResponse = {
        delayId,
        auditId,
        tripId: trip.tripId,
        trainNumber: trip.trainNumber,
        serviceDate: trip.serviceDate,
        delaySequence: nextDelaySequence,
        fromStationId: request.fromStationId,
        appliedDelayMinutes: request.delayMinutes,
        cumulativeDelayAtStopMinutes: updatedTargetStop.departureDelayMinutes,
        stops: updatedStops.map(stopToWire),
      };

      await this.requests.record(ctx, {
        idempotencyKey: scopeKey,
        fingerprint,
        responseJson: JSON.stringify(res),
      });

      return res;
    });

    await this.flushPendingInvalidations();
    return response;
  }

  async getTripOperationalState(
    tripId: string,
  ): Promise<TripOperationalStateResponse> {
    const trip = await this.repository.findTripCancellationSummary({ tripId });
    if (!trip) {
      throw new CatalogSearchError(ErrorCode.RESOURCE_NOT_FOUND, [
        {
          field: 'tripId',
          rejectedValue: tripId,
          issueKey: 'ISSUE_TRIP_NOT_FOUND',
        },
      ]);
    }
    return {
      tripId: trip.tripId,
      status: trip.status,
      cancellationId: trip.cancellationId ?? undefined,
      cancelledAt: trip.cancelledAt?.toISOString() ?? undefined,
      delaySequence: trip.delaySequence,
    };
  }

  async flushPendingInvalidations(): Promise<void> {
    if (this.redis && !this.redis.isAvailable()) return;
    let pending;
    try {
      pending = await this.repository.findUnappliedInvalidations();
    } catch {
      return;
    }
    for (const row of pending) {
      const payload = row.payload as {
        tripId?: string;
        orderedPairs?: StationPairV1[];
      };
      if (!payload.tripId) continue;
      try {
        for (const pair of payload.orderedPairs ?? []) {
          await this.routeVersion.incrementRouteVersionStrict(
            pair.originStationId,
            pair.destinationStationId,
          );
          await this.tripStops.invalidate(
            payload.tripId,
            pair.originStationId,
            pair.destinationStationId,
          );
        }
        if (row.kind === 'trip.cancelled' && this.cache) {
          const key = availabilityVersionCacheKey(payload.tripId);
          let v = await this.cache.increment(key);
          if (v === 1) v = await this.cache.increment(key);
          if (v === null) {
            throw new Error('Redis availability increment failed');
          }
        }
        await this.repository.markInvalidationApplied(row.id);
      } catch (error: unknown) {
        this.logger.warn(
          `Deferred cache invalidation ${row.id} (${row.kind}) because Redis is unreachable: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }
    }
  }

  private validateTarget(target: {
    tripId?: string;
    trainNumber?: number;
    serviceDate?: string;
  }): void {
    const hasTripId = typeof target.tripId === 'string' && target.tripId.length > 0;
    const hasTrainDate =
      typeof target.trainNumber === 'number' &&
      Number.isInteger(target.trainNumber) &&
      typeof target.serviceDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(target.serviceDate);
    if (hasTripId === hasTrainDate) {
      throw new CatalogSearchError(ErrorCode.VALIDATION_ERROR, [
        {
          field: 'tripId',
          rejectedValue: target.tripId,
          issueKey: 'ISSUE_VALIDATION_FAILED',
        },
      ]);
    }
  }
}

