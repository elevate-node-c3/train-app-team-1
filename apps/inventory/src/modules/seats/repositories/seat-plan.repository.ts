import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';

import {
  composeAllocationOutcome,
  type AllocationOutcome,
  type HoldEventLegV1,
  type HoldLifecyclePayloadV1,
} from '@app/contracts';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';

import { parseInt4Range, stationsInUse } from '../segment.js';
import type { SeatPlan } from '../seat-plan.js';

export type ApplyOutcome =
  | {
      kind: 'created';
      seatCount: number;
      seatCountByClass: Record<string, number>;
    }
  | { kind: 'skipped'; reason: 'stale-version' }
  | {
      kind: 'refused';
      reason:
        'occupied-seats-dropped' | 'stops-changed' | 'hold-promise-changed';
      occupiedSeatNumbers: string[];
      occupiedStationIds: string[];
    };

interface ExistingSeatRow {
  id: string;
  seatNumber: string;
  coachNumber: number;
}

interface ExistingCoachRow {
  id: string;
  coachNumber: number;
}

interface ExistingStopRow {
  position: number;
  stationId: string;
}

interface OccupiedRow {
  seatNumber: string;
  segment: string;
}

/**
 * Writes a seat plan all-or-nothing. Neither method opens its own transaction:
 * the caller (Task 9's consumer) owns one TransactionContext per publication
 * so the outbox append lands with the same writes (spec §9 step 4).
 */
@Injectable()
export class SeatPlanRepository {
  async apply(ctx: TransactionContext, plan: SeatPlan): Promise<ApplyOutcome> {
    const manager = entityManagerOf(ctx);

    // A savepoint, not a second transaction: the version-guard upsert below
    // must be reversible when refusalFor finds an occupied seat the new plan
    // would drop, without discarding anything the caller already wrote to ctx.
    const savepoint = `seat_plan_apply_${randomUUID().replaceAll('-', '_')}`;
    await manager.query(`SAVEPOINT ${savepoint}`);

    // Single atomic statement so a brand-new trip and a republished one share
    // one decision point: whichever version is higher always wins, regardless
    // of which concurrent INSERT ... ON CONFLICT reaches Postgres first (a
    // plain INSERT with no conflict target would let two concurrent
    // first-time applies race on commit order instead of version).
    const upserted: { id: string }[] = await manager.query(
      `INSERT INTO inventory_trip
         (id, status, timetable_version, train_id, train_number, service_date)
       VALUES ($1, 'on_sale', $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE
         SET timetable_version = EXCLUDED.timetable_version,
             updated_at = now()
         WHERE inventory_trip.status <> 'closed'
           AND inventory_trip.timetable_version < EXCLUDED.timetable_version
       RETURNING id`,
      [
        plan.tripId,
        plan.timetableVersion,
        plan.trainId,
        plan.trainNumber,
        plan.serviceDate,
      ],
    );

    if (upserted.length === 0) {
      // WHERE filtered out the update: either closed, or stale/equal version.
      await manager.query(`RELEASE SAVEPOINT ${savepoint}`);
      return { kind: 'skipped', reason: 'stale-version' };
    }

    // The trip upsert owns the same lock used by holds. Expired occupations
    // no longer protect a layout; their durable head/event remains for expiry.
    await manager.query(
      `UPDATE seat_occupation
       SET released_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE trip_id = $1 AND state = 'held'
         AND released_at IS NULL AND hold_expires_at <= clock_timestamp()`,
      [plan.tripId],
    );
    const refusal =
      (await this.holdPromiseRefusal(manager, plan)) ??
      (await this.refusalFor(manager, plan));
    if (refusal) {
      await manager.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await manager.query(`RELEASE SAVEPOINT ${savepoint}`);
      return refusal;
    }

    await this.replaceStops(manager, plan);
    await this.dropUnplannedSeatsAndCoaches(manager, plan);
    const coachIdByNumber = await this.upsertCoaches(manager, plan);
    await this.upsertSeats(manager, plan, coachIdByNumber);

    await manager.query(`RELEASE SAVEPOINT ${savepoint}`);

    return {
      kind: 'created',
      seatCount: plan.seats.length,
      seatCountByClass: this.seatCountByClass(plan),
    };
  }

  /**
   * Touches no occupation: existing holds and sold tickets survive for the
   * refund flow (Task 9's withdrawn-trip handler).
   */
  async close(ctx: TransactionContext, tripId: string): Promise<void> {
    const manager = entityManagerOf(ctx);
    // UPDATE returns TypeORM's [rows, affected] pair, unlike INSERT ... RETURNING,
    // which returns rows directly. Destructure so an empty match is visible.
    const [closed] = (await manager.query(
      `UPDATE inventory_trip
       SET status = 'closed',
           closed_reason = COALESCE(closed_reason, 'withdrawn'),
           updated_at = now()
       WHERE id = $1
       RETURNING id`,
      [tripId],
    )) as [{ id: string }[], number];
    if (closed.length === 0) {
      // A withdrawal can arrive before a transiently failing publication.
      // Silently succeeding would leave the later publication on sale forever,
      // so fail transiently and let the platform retry, then dead-letter.
      throw new Error(`Cannot close unknown trip ${tripId}`);
    }
  }

  /**
   * Close a cancelled trip (BR-48), release active held occupations back so
   * holds (including round-trips) are terminated cleanly, and leave sold seats
   * untouched so no seat returns to sale.
   */
  async cancelTripAndReleaseHolds(
    ctx: TransactionContext,
    tripId: string,
    now: Date,
  ): Promise<{ closed: boolean; releasedHolds: HoldLifecyclePayloadV1[] }> {
    const manager = entityManagerOf(ctx);
    const [closedRows] = (await manager.query(
      `UPDATE inventory_trip
          SET status = 'closed',
              closed_reason = 'cancelled',
              updated_at = $2
        WHERE id = $1
        RETURNING id`,
      [tripId, now],
    )) as [{ id: string }[], number];

    if (closedRows.length === 0) {
      return { closed: false, releasedHolds: [] };
    }

    const holdRows = (await manager.query(
      `WITH target_holds AS (
         SELECT DISTINCT h.id
           FROM seat_hold_group h
           JOIN seat_hold_leg l ON l.hold_id = h.id
          WHERE l.trip_id = $1
            AND h.state = 'held'
          ORDER BY h.id
       ),
       updated_holds AS (
         UPDATE seat_hold_group h
            SET state = 'cancelled',
                version = h.version + 1,
                released_at = $2,
                updated_at = $2
           FROM target_holds t
          WHERE h.id = t.id
         RETURNING h.id, h.booking_key, h.owner_id, h.version,
                   h.expires_at, h.extension_used
       )
       SELECT u.id AS "holdId",
              u.booking_key AS "bookingKey",
              u.owner_id AS "ownerId",
              u.version,
              u.expires_at AS "expiresAt",
              u.extension_used AS "extensionUsed",
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'tripId', l.trip_id,
                  'travelClassId', l.travel_class_id,
                  'originStationId', l.origin_station_id,
                  'destinationStationId', l.destination_station_id,
                  'originPosition', l.origin_position,
                  'destinationPosition', l.destination_position,
                  'outcome', l.outcome
                ) ORDER BY l.trip_id)
                FROM seat_hold_leg l WHERE l.hold_id = u.id
              ), '[]'::jsonb) AS legs
         FROM updated_holds u
        ORDER BY u.id`,
      [tripId, now],
    )) as Array<{
      holdId: string;
      bookingKey: string;
      ownerId: string;
      version: number;
      expiresAt: Date | string;
      extensionUsed: boolean;
      legs: Array<HoldEventLegV1 & { outcome: AllocationOutcome }>;
    }>;

    if (holdRows.length > 0) {
      await manager.query(
        `UPDATE seat_occupation
            SET state = 'released',
                hold_expires_at = NULL,
                released_at = $2,
                updated_at = $2
          WHERE hold_id = ANY($1::uuid[])
            AND state = 'held'
            AND released_at IS NULL`,
        [holdRows.map((h) => h.holdId), now],
      );
    }

    const releasedHolds: HoldLifecyclePayloadV1[] = holdRows.map((row) => ({
      holdId: row.holdId,
      bookingKey: row.bookingKey,
      ownerId: row.ownerId,
      aggregateVersion: Number(row.version),
      state: 'CANCELLED',
      allocationOutcome: composeAllocationOutcome(
        row.legs.map((l) => l.outcome),
      ),
      legs: row.legs,
      expiresAt: new Date(row.expiresAt).toISOString(),
      extensionUsed: Boolean(row.extensionUsed),
      reason: 'released',
    }));

    return { closed: true, releasedHolds };
  }

  /** Shift inventory stop instants for BR-16 sales-cutoff enforcement after a delay. */
  async applyDelay(
    ctx: TransactionContext,
    input: {
      tripId: string;
      delaySequence: number;
      fromPosition: number;
      deltaMinutes: number;
    },
  ): Promise<boolean> {
    const manager = entityManagerOf(ctx);
    const [updated] = (await manager.query(
      `UPDATE inventory_trip
          SET delay_sequence = $2,
              updated_at = now()
        WHERE id = $1
          AND delay_sequence < $2
        RETURNING id`,
      [input.tripId, input.delaySequence],
    )) as [{ id: string }[], number];

    if (updated.length === 0) return false;

    await manager.query(
      `UPDATE trip_stop
          SET departure_at = CASE
                WHEN departure_at IS NOT NULL
                  THEN departure_at + ($3 * interval '1 minute')
                ELSE NULL
              END,
              arrival_at = CASE
                WHEN position > $2 AND arrival_at IS NOT NULL
                  THEN arrival_at + ($3 * interval '1 minute')
                ELSE arrival_at
              END
        WHERE trip_id = $1
          AND position >= $2`,
      [input.tripId, input.fromPosition, input.deltaMinutes],
    );
    return true;
  }

  private seatCountByClass(plan: SeatPlan): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const seat of plan.seats) {
      counts[seat.travelClassId] = (counts[seat.travelClassId] ?? 0) + 1;
    }
    return counts;
  }

  /** Keys existing and planned seats the same way: coach number + seat number. */
  private desiredSeatKeys(plan: SeatPlan): Set<string> {
    const coachNumberById = new Map(
      plan.coaches.map((coach) => [coach.id, coach.coachNumber]),
    );
    return new Set(
      plan.seats.map(
        (seat) => `${coachNumberById.get(seat.coachId)}:${seat.seatNumber}`,
      ),
    );
  }

  private async existingSeats(
    manager: EntityManager,
    tripId: string,
  ): Promise<ExistingSeatRow[]> {
    return manager.query(
      `SELECT ts.id AS "id", ts.seat_number AS "seatNumber", tc.coach_number AS "coachNumber"
       FROM trip_seat ts JOIN trip_coach tc ON tc.id = ts.trip_coach_id
       WHERE ts.trip_id = $1`,
      [tripId],
    );
  }

  /** Never shorten an active hold's promised sale window or change its class. */
  private async holdPromiseRefusal(
    manager: EntityManager,
    plan: SeatPlan,
  ): Promise<ApplyOutcome | null> {
    const promised: {
      originStationId: string;
      expiresAt: Date;
      coachNumber: number;
      seatNumber: string;
      travelClassId: string;
    }[] = await manager.query(
      `SELECT a.origin_station_id AS "originStationId", h.expires_at AS "expiresAt",
              a.coach_number AS "coachNumber", a.seat_number AS "seatNumber",
              a.travel_class_id AS "travelClassId"
       FROM seat_hold_group h
       JOIN seat_hold_assignment a ON a.hold_id = h.id
       WHERE a.trip_id = $1 AND h.state = 'held' AND h.expires_at > clock_timestamp()`,
      [plan.tripId],
    );
    const coachNumbers = new Map(
      plan.coaches.map((coach) => [coach.id, coach.coachNumber]),
    );
    const plannedSeats = new Map(
      plan.seats.map((seat) => [
        `${coachNumbers.get(seat.coachId)}:${seat.seatNumber}`,
        seat,
      ]),
    );
    const incompatible = promised.filter((promise) => {
      const departure = plan.stops.find(
        (stop) => stop.stationId === promise.originStationId,
      )?.departureAt;
      const seat = plannedSeats.get(
        `${promise.coachNumber}:${promise.seatNumber}`,
      );
      return (
        !departure ||
        departure.getTime() - 15 * 60_000 < promise.expiresAt.getTime() ||
        (seat !== undefined && seat.travelClassId !== promise.travelClassId)
      );
    });
    if (incompatible.length === 0) return null;
    return {
      kind: 'refused',
      reason: 'hold-promise-changed',
      occupiedSeatNumbers: [
        ...new Set(incompatible.map((promise) => promise.seatNumber)),
      ],
      occupiedStationIds: [
        ...new Set(incompatible.map((promise) => promise.originStationId)),
      ],
    };
  }

  /**
   * Refuse before writing anything if the new layout would drop a seat an
   * active occupation still claims. A released occupation does not protect
   * its seat — only rows with released_at IS NULL count.
   */
  private async refusalFor(
    manager: EntityManager,
    plan: SeatPlan,
  ): Promise<ApplyOutcome | null> {
    const existing = await this.existingSeats(manager, plan.tripId);
    const desired = this.desiredSeatKeys(plan);
    const dropped = existing.filter(
      (seat) => !desired.has(`${seat.coachNumber}:${seat.seatNumber}`),
    );

    const existingStops = await this.existingStops(manager, plan.tripId);
    // Inserting, removing or reordering a stop changes what every position
    // means, so an occupation's segment would silently point at a different
    // stretch of railway. Refuse while anything is occupied.
    const stopsChanged =
      existing.length > 0 && this.stopsChanged(existingStops, plan);

    if (dropped.length === 0 && !stopsChanged) return null;

    const occupied = stopsChanged
      ? await this.activeOccupationsForTrip(manager, plan.tripId)
      : await this.activeOccupationsForSeats(
          manager,
          dropped.map((seat) => seat.id),
        );
    if (occupied.length === 0) return null;

    const stationByPosition = new Map(
      existingStops.map((stop) => [stop.position, stop.stationId]),
    );

    const occupiedStationIds = new Set<string>();
    for (const row of occupied) {
      // No timestamp decides this: stationsInUse reads only the segment's stop order.
      for (const position of stationsInUse(parseInt4Range(row.segment))) {
        const stationId = stationByPosition.get(position);
        if (stationId) occupiedStationIds.add(stationId);
      }
    }

    return {
      kind: 'refused',
      reason: stopsChanged ? 'stops-changed' : 'occupied-seats-dropped',
      occupiedSeatNumbers: [...new Set(occupied.map((row) => row.seatNumber))],
      occupiedStationIds: [...occupiedStationIds],
    };
  }

  private async existingStops(
    manager: EntityManager,
    tripId: string,
  ): Promise<ExistingStopRow[]> {
    return manager.query(
      `SELECT position, station_id AS "stationId"
       FROM trip_stop
       WHERE trip_id = $1
       ORDER BY position`,
      [tripId],
    );
  }

  private stopsChanged(existing: ExistingStopRow[], plan: SeatPlan): boolean {
    if (existing.length !== plan.stops.length) return true;
    return plan.stops.some(
      (stop, index) =>
        existing[index].position !== stop.position ||
        existing[index].stationId !== stop.stationId,
    );
  }

  private async activeOccupationsForSeats(
    manager: EntityManager,
    seatIds: string[],
  ): Promise<OccupiedRow[]> {
    if (seatIds.length === 0) return [];
    return manager.query(
      `SELECT ts.seat_number AS "seatNumber", so.segment AS "segment"
       FROM seat_occupation so
       JOIN trip_seat ts ON ts.id = so.trip_seat_id
       WHERE so.trip_seat_id = ANY($1::uuid[]) AND so.released_at IS NULL`,
      [seatIds],
    );
  }

  private async activeOccupationsForTrip(
    manager: EntityManager,
    tripId: string,
  ): Promise<OccupiedRow[]> {
    return manager.query(
      `SELECT ts.seat_number AS "seatNumber", so.segment AS "segment"
       FROM seat_occupation so
       JOIN trip_seat ts ON ts.id = so.trip_seat_id
       WHERE so.trip_id = $1 AND so.released_at IS NULL`,
      [tripId],
    );
  }

  /** Stops carry no occupation; always replace them with the plan's current order. */
  private async replaceStops(
    manager: EntityManager,
    plan: SeatPlan,
  ): Promise<void> {
    await manager.query(`DELETE FROM trip_stop WHERE trip_id = $1`, [
      plan.tripId,
    ]);
    if (plan.stops.length === 0) return;

    const values: string[] = [];
    const params: unknown[] = [];
    plan.stops.forEach((stop, index) => {
      const offset = index * 5;
      values.push(
        `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5})`,
      );
      params.push(
        plan.tripId,
        stop.position,
        stop.stationId,
        stop.arrivalAt,
        stop.departureAt,
      );
    });

    await manager.query(
      `INSERT INTO trip_stop (trip_id, position, station_id, arrival_at, departure_at)
       VALUES ${values.join(', ')}`,
      params,
    );
  }

  /** refusalFor already proved none of these are occupied. */
  private async dropUnplannedSeatsAndCoaches(
    manager: EntityManager,
    plan: SeatPlan,
  ): Promise<void> {
    const existing = await this.existingSeats(manager, plan.tripId);
    const desired = this.desiredSeatKeys(plan);
    const droppedSeatIds = existing
      .filter((seat) => !desired.has(`${seat.coachNumber}:${seat.seatNumber}`))
      .map((seat) => seat.id);

    if (droppedSeatIds.length > 0) {
      // refusalFor already proved none of these are actively occupied, so any
      // remaining seat_occupation rows here are released; RESTRICT still
      // blocks the seat delete until those released rows go too.
      await manager.query(
        `DELETE FROM seat_occupation WHERE trip_seat_id = ANY($1::uuid[])`,
        [droppedSeatIds],
      );
      await manager.query(`DELETE FROM trip_seat WHERE id = ANY($1::uuid[])`, [
        droppedSeatIds,
      ]);
    }

    const existingCoaches: ExistingCoachRow[] = await manager.query(
      `SELECT id, coach_number AS "coachNumber" FROM trip_coach WHERE trip_id = $1`,
      [plan.tripId],
    );
    const desiredCoachNumbers = new Set(
      plan.coaches.map((coach) => coach.coachNumber),
    );
    const droppedCoachNumbers = existingCoaches
      .filter((coach) => !desiredCoachNumbers.has(coach.coachNumber))
      .map((coach) => coach.coachNumber);

    if (droppedCoachNumbers.length > 0) {
      await manager.query(
        `DELETE FROM trip_coach WHERE trip_id = $1 AND coach_number = ANY($2::int[])`,
        [plan.tripId, droppedCoachNumbers],
      );
    }
  }

  /**
   * Insert coaches new to this trip; an existing coach number keeps its row
   * and id but takes the new layout's mutable attributes. DO NOTHING would
   * leave a reclassified coach, and every seat's denormalised class, stale
   * for the life of the trip (spec §6.10).
   */
  private async upsertCoaches(
    manager: EntityManager,
    plan: SeatPlan,
  ): Promise<Map<number, string>> {
    if (plan.coaches.length > 0) {
      const values: string[] = [];
      const params: unknown[] = [];
      plan.coaches.forEach((coach, index) => {
        const offset = index * 7;
        values.push(
          `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, ` +
            `$${offset + 5}, $${offset + 6}, $${offset + 7})`,
        );
        params.push(
          coach.id,
          plan.tripId,
          coach.coachNumber,
          coach.position,
          coach.travelClassId,
          coach.travelClassNameEn,
          coach.travelClassNameAr,
        );
      });

      await manager.query(
        `INSERT INTO trip_coach
           (id, trip_id, coach_number, position, travel_class_id,
            travel_class_name_en, travel_class_name_ar)
         VALUES ${values.join(', ')}
         ON CONFLICT (trip_id, coach_number) DO UPDATE
           SET position = EXCLUDED.position,
               travel_class_id = EXCLUDED.travel_class_id,
               travel_class_name_en = EXCLUDED.travel_class_name_en,
               travel_class_name_ar = EXCLUDED.travel_class_name_ar`,
        params,
      );
    }

    const rows: ExistingCoachRow[] = await manager.query(
      `SELECT id, coach_number AS "coachNumber" FROM trip_coach WHERE trip_id = $1`,
      [plan.tripId],
    );
    return new Map(rows.map((row) => [row.coachNumber, row.id]));
  }

  /**
   * Insert seats new to this trip, against each coach's real (possibly
   * pre-existing) id. A seat that keeps its number keeps its id but takes the
   * new layout's mutable attributes; seat_number is text so labels like 1A
   * never collide with 1.
   */
  private async upsertSeats(
    manager: EntityManager,
    plan: SeatPlan,
    coachIdByNumber: Map<number, string>,
  ): Promise<void> {
    if (plan.seats.length === 0) return;

    const coachNumberById = new Map(
      plan.coaches.map((coach) => [coach.id, coach.coachNumber]),
    );
    const values: string[] = [];
    const params: unknown[] = [];

    plan.seats.forEach((seat, index) => {
      const coachNumber = coachNumberById.get(seat.coachId);
      const coachId =
        coachNumber === undefined
          ? undefined
          : coachIdByNumber.get(coachNumber);
      if (!coachId) {
        throw new Error(
          `Seat ${seat.id} names coach ${seat.coachId}, which is not in this plan`,
        );
      }

      const offset = index * 8;
      values.push(
        `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, ` +
          `$${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8})`,
      );
      params.push(
        seat.id,
        plan.tripId,
        coachId,
        seat.seatNumber,
        seat.travelClassId,
        seat.rowNumber,
        seat.side,
        seat.seatIndexInSide,
      );
    });

    await manager.query(
      `INSERT INTO trip_seat
         (id, trip_id, trip_coach_id, seat_number, travel_class_id,
          row_number, side, seat_index_in_side)
       VALUES ${values.join(', ')}
       ON CONFLICT (trip_coach_id, seat_number) DO UPDATE
         SET travel_class_id = EXCLUDED.travel_class_id,
             row_number = EXCLUDED.row_number,
             side = EXCLUDED.side,
             seat_index_in_side = EXCLUDED.seat_index_in_side`,
      params,
    );
  }
}
