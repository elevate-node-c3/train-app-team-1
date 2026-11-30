import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import type { StationPairV1 } from '@app/contracts';

import {
  CatalogCacheInvalidationPendingEntity,
  type PendingInvalidationKind,
} from '../../invalidation/entities/catalog-cache-invalidation-pending.entity.js';

export type LockedDatedTripRow = {
  tripId: string;
  trainId: string;
  trainNumber: number;
  serviceDate: string;
  status: 'draft' | 'published' | 'withdrawn' | 'cancelled';
  cancellationId: string | null;
  cancelledAt: Date | null;
  cancellationReason: string | null;
  delaySequence: number;
};

export type LockedTripStopRow = {
  id: string;
  stationId: string;
  stationNameEn: string;
  stationNameAr: string;
  position: number;
  arrivalAt: Date | null;
  departureAt: Date | null;
  arrivalDelayMinutes: number;
  departureDelayMinutes: number;
};

@Injectable()
export class TripDisruptionRepository {
  constructor(private readonly dataSource: DataSource) {}

  async lockTripByTarget(
    ctx: TransactionContext,
    target: { tripId?: string; trainNumber?: number; serviceDate?: string },
  ): Promise<LockedDatedTripRow | null> {
    const manager = entityManagerOf(ctx);
    const rows = (await manager.query(
      target.tripId
        ? `SELECT t.id AS trip_id, t.train_id, tr.train_number,
                  t.service_date::text AS service_date, t.status,
                  t.cancellation_id, t.cancelled_at, t.cancellation_reason,
                  t.delay_sequence
             FROM dated_trip t
             JOIN train tr ON tr.id = t.train_id
            WHERE t.id = $1
            FOR UPDATE OF t`
        : `SELECT t.id AS trip_id, t.train_id, tr.train_number,
                  t.service_date::text AS service_date, t.status,
                  t.cancellation_id, t.cancelled_at, t.cancellation_reason,
                  t.delay_sequence
             FROM dated_trip t
             JOIN train tr ON tr.id = t.train_id
            WHERE tr.train_number = $1
              AND t.service_date = $2::date
            FOR UPDATE OF t`,
      target.tripId
        ? [target.tripId]
        : [target.trainNumber, target.serviceDate],
    )) as Array<{
      trip_id: string;
      train_id: string;
      train_number: number;
      service_date: string;
      status: LockedDatedTripRow['status'];
      cancellation_id: string | null;
      cancelled_at: Date | null;
      cancellation_reason: string | null;
      delay_sequence: number;
    }>;

    const row = rows[0];
    if (!row) return null;
    return {
      tripId: row.trip_id,
      trainId: row.train_id,
      trainNumber: Number(row.train_number),
      serviceDate: row.service_date,
      status: row.status,
      cancellationId: row.cancellation_id,
      cancelledAt: row.cancelled_at ? new Date(row.cancelled_at) : null,
      cancellationReason: row.cancellation_reason,
      delaySequence: Number(row.delay_sequence ?? 0),
    };
  }

  async findTripCancellationSummary(lookup: {
    tripId?: string;
    cancellationId?: string;
  }): Promise<LockedDatedTripRow | null> {
    const rows = (await this.dataSource.query(
      lookup.tripId
        ? `SELECT t.id AS trip_id, t.train_id, tr.train_number,
                  t.service_date::text AS service_date, t.status,
                  t.cancellation_id, t.cancelled_at, t.cancellation_reason,
                  t.delay_sequence
             FROM dated_trip t
             JOIN train tr ON tr.id = t.train_id
            WHERE t.id = $1`
        : `SELECT t.id AS trip_id, t.train_id, tr.train_number,
                  t.service_date::text AS service_date, t.status,
                  t.cancellation_id, t.cancelled_at, t.cancellation_reason,
                  t.delay_sequence
             FROM dated_trip t
             JOIN train tr ON tr.id = t.train_id
            WHERE t.cancellation_id = $1`,
      [lookup.tripId ?? lookup.cancellationId],
    )) as Array<{
      trip_id: string;
      train_id: string;
      train_number: number;
      service_date: string;
      status: LockedDatedTripRow['status'];
      cancellation_id: string | null;
      cancelled_at: Date | null;
      cancellation_reason: string | null;
      delay_sequence: number;
    }>;

    const row = rows[0];
    if (!row) return null;
    return {
      tripId: row.trip_id,
      trainId: row.train_id,
      trainNumber: Number(row.train_number),
      serviceDate: row.service_date,
      status: row.status,
      cancellationId: row.cancellation_id,
      cancelledAt: row.cancelled_at ? new Date(row.cancelled_at) : null,
      cancellationReason: row.cancellation_reason,
      delaySequence: Number(row.delay_sequence ?? 0),
    };
  }

  async loadStopsForUpdate(
    ctx: TransactionContext,
    tripId: string,
  ): Promise<LockedTripStopRow[]> {
    const rows = (await entityManagerOf(ctx).query(
      `SELECT ts.id, ts.station_id, st.name_en, st.name_ar, ts.position,
              ts.arrival_at, ts.departure_at,
              ts.arrival_delay_minutes, ts.departure_delay_minutes
         FROM trip_stop ts
         JOIN station st ON st.id = ts.station_id
        WHERE ts.trip_id = $1
        ORDER BY ts.position ASC
        FOR UPDATE OF ts`,
      [tripId],
    )) as Array<{
      id: string;
      station_id: string;
      name_en: string;
      name_ar: string;
      position: number;
      arrival_at: Date | null;
      departure_at: Date | null;
      arrival_delay_minutes: number;
      departure_delay_minutes: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      stationId: row.station_id,
      stationNameEn: row.name_en,
      stationNameAr: row.name_ar,
      position: Number(row.position),
      arrivalAt: row.arrival_at ? new Date(row.arrival_at) : null,
      departureAt: row.departure_at ? new Date(row.departure_at) : null,
      arrivalDelayMinutes: Number(row.arrival_delay_minutes ?? 0),
      departureDelayMinutes: Number(row.departure_delay_minutes ?? 0),
    }));
  }

  async markTripCancelled(
    ctx: TransactionContext,
    input: {
      tripId: string;
      cancellationId: string;
      cancelledBy: string;
      reason: string;
      cancelledAt: Date;
    },
  ): Promise<void> {
    await entityManagerOf(ctx).query(
      `UPDATE dated_trip
          SET status = 'cancelled',
              cancellation_id = $2,
              cancelled_at = $3,
              cancelled_by = $4,
              cancellation_reason = $5
        WHERE id = $1`,
      [
        input.tripId,
        input.cancellationId,
        input.cancelledAt,
        input.cancelledBy,
        input.reason,
      ],
    );
  }

  async applyStopDelay(
    ctx: TransactionContext,
    input: {
      tripId: string;
      fromPosition: number;
      deltaMinutes: number;
      nextDelaySequence: number;
    },
  ): Promise<void> {
    const manager = entityManagerOf(ctx);
    await manager.query(
      `UPDATE dated_trip
          SET delay_sequence = $2
        WHERE id = $1`,
      [input.tripId, input.nextDelaySequence],
    );
    await manager.query(
      `UPDATE trip_stop
          SET departure_delay_minutes = CASE
                WHEN departure_at IS NOT NULL THEN departure_delay_minutes + $3
                ELSE departure_delay_minutes
              END,
              arrival_delay_minutes = CASE
                WHEN position > $2 AND arrival_at IS NOT NULL
                  THEN arrival_delay_minutes + $3
                ELSE arrival_delay_minutes
              END
        WHERE trip_id = $1
          AND position >= $2`,
      [input.tripId, input.fromPosition, input.deltaMinutes],
    );
  }

  async appendPendingInvalidation(
    ctx: TransactionContext,
    id: string,
    kind: PendingInvalidationKind,
    tripId: string,
    orderedPairs: StationPairV1[],
  ): Promise<void> {
    const repo = entityManagerOf(ctx).getRepository(
      CatalogCacheInvalidationPendingEntity,
    );
    const entity = new CatalogCacheInvalidationPendingEntity();
    entity.id = id;
    entity.kind = kind;
    entity.payload = { tripId, orderedPairs };
    entity.appliedAt = null;
    await repo.save(entity);
  }

  async findUnappliedInvalidations(
    limit = 50,
  ): Promise<CatalogCacheInvalidationPendingEntity[]> {
    return this.dataSource
      .getRepository(CatalogCacheInvalidationPendingEntity)
      .createQueryBuilder('p')
      .where('p.appliedAt IS NULL')
      .orderBy('p.createdAt', 'ASC')
      .limit(limit)
      .getMany();
  }

  async markInvalidationApplied(id: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE catalog_cache_invalidation_pending
          SET applied_at = now()
        WHERE id = $1 AND applied_at IS NULL`,
      [id],
    );
  }
}
