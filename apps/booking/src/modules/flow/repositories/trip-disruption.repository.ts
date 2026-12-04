import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type EntityManager, type Repository } from 'typeorm';
import {
  civilDateTimeOf,
  type BookingAffectedByDelayPayloadV1,
  type BookingTripCancellationProgress,
  type DelayedTicketSummaryV1,
  type ParkedSagaSummary,
  type TripCancellationBookingVoidedPayloadV1,
  type TripCancellationNotifiedPayloadV1,
  type TripCancelledPayloadV1,
  type TripDelayedPayloadV1,
  type TripSeatsClosedPayloadV1,
  type VoidedTicketSummaryV1,
} from '@app/contracts';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';

import {
  OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS,
  OPS2_DISCOVERING_OVERDUE_SECONDS,
} from '../../../config/saga-sweeper.settings.js';

import { TicketEntity } from '../entities/ticket.entity.js';
import { isIssued, type IssuedTicket } from '../../tickets/ticket-view.js';

const VOID_CHUNK_BOOKINGS = 50;

export type TripCancellationRunRow = {
  cancellation_id: string;
  trip_id: string;
  audit_id: string;
  train_number: number;
  service_date: string;
  reason: string;
  cancelled_at: Date;
  status: 'discovering' | 'voiding' | 'awaiting_refunds' | 'finished';
  total_tickets: number | null;
  total_bookings: number | null;
  voided_tickets: number;
  refunded_count: number;
  failed_count: number;
  notified_bookings: number;
  total_affected_bookings: number | null;
  seats_closed: boolean;
  finished_at: Date | null;
  sweep_attempts?: number;
  last_sweep_error?: string | null;
  parked_at?: Date | null;
  parked_reason?: string | null;
};

@Injectable()
export class TripDisruptionRepository {
  constructor(
    @InjectRepository(TicketEntity)
    private readonly tickets: Repository<TicketEntity>,
  ) {}

  async recordTripCancelled(
    ctx: TransactionContext,
    payload: TripCancelledPayloadV1,
  ): Promise<{ inserted: boolean; run: TripCancellationRunRow }> {
    const manager = entityManagerOf(ctx);
    const cancelledAt = new Date(payload.cancelledAt);

    await manager.query(
      `INSERT INTO cancelled_trip (trip_id, cancellation_id, audit_id, reason, cancelled_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (trip_id) DO NOTHING`,
      [
        payload.tripId,
        payload.cancellationId,
        payload.auditId,
        payload.reason,
        cancelledAt,
      ],
    );

    const insertedRows = unwrap<TripCancellationRunRow>(
      await manager.query(
        `INSERT INTO trip_cancellation_run (
           cancellation_id, trip_id, audit_id, train_number, service_date,
           reason, cancelled_at, status, next_attempt_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'discovering', now())
         ON CONFLICT (trip_id) DO NOTHING
         RETURNING *`,
        [
          payload.cancellationId,
          payload.tripId,
          payload.auditId,
          payload.trainNumber,
          payload.serviceDate,
          payload.reason,
          cancelledAt,
        ],
      ),
    );

    if (insertedRows.length > 0) {
      return { inserted: true, run: insertedRows[0] };
    }

    const existing = unwrap<TripCancellationRunRow>(
      await manager.query(
        `SELECT * FROM trip_cancellation_run WHERE trip_id = $1 LIMIT 1`,
        [payload.tripId],
      ),
    );
    return { inserted: false, run: existing[0] };
  }

  async findProgress(query: {
    tripId?: string;
    cancellationId?: string;
  }): Promise<BookingTripCancellationProgress | null> {
    const rows = query.cancellationId
      ? await this.tickets.query(
          `SELECT * FROM trip_cancellation_run WHERE cancellation_id = $1 LIMIT 1`,
          [query.cancellationId],
        )
      : query.tripId
        ? await this.tickets.query(
            `SELECT * FROM trip_cancellation_run WHERE trip_id = $1 LIMIT 1`,
            [query.tripId],
          )
        : [];
    const row = unwrap<TripCancellationRunRow>(rows)[0];
    return row ? toProgress(row) : null;
  }

  async claimDueCancellationRun(
    workerId: string,
  ): Promise<TripCancellationRunRow | null> {
    const rows = unwrap<TripCancellationRunRow>(
      await this.tickets.query(
        `WITH next_run AS (
           SELECT cancellation_id
             FROM trip_cancellation_run
            WHERE parked_at IS NULL
              AND status IN ('discovering', 'voiding')
              AND (lease_until IS NULL OR lease_until < now())
              AND next_attempt_at <= now()
            ORDER BY next_attempt_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
         )
         UPDATE trip_cancellation_run r
            SET lease_owner = $1,
                lease_until = now() + interval '20 seconds',
                updated_at = now()
           FROM next_run
          WHERE r.cancellation_id = next_run.cancellation_id
         RETURNING r.*`,
        [workerId],
      ),
    );
    return rows[0] ?? null;
  }

  async postponeCancellationRun(
    cancellationId: string,
    workerId: string,
    delayMs = 2_000,
  ): Promise<void> {
    await this.tickets.query(
      `UPDATE trip_cancellation_run
          SET lease_owner = NULL,
              lease_until = NULL,
              next_attempt_at = now() + ($3 * interval '1 millisecond'),
              updated_at = now()
        WHERE cancellation_id = $1 AND lease_owner = $2`,
      [cancellationId, workerId, delayMs],
    );
  }

  async discoverTargets(
    ctx: TransactionContext,
    cancellationId: string,
    tripId: string,
  ): Promise<{ run: TripCancellationRunRow; justFinished: boolean }> {
    const manager = entityManagerOf(ctx);
    const locked = unwrap<TripCancellationRunRow>(
      await manager.query(
        `SELECT * FROM trip_cancellation_run WHERE cancellation_id = $1 FOR UPDATE`,
        [cancellationId],
      ),
    )[0];
    if (!locked) {
      throw new Error(`Missing cancellation run ${cancellationId}`);
    }
    if (locked.status !== 'discovering') {
      return { run: locked, justFinished: false };
    }

    const counts = unwrap<{ total_tickets: number; total_bookings: number }>(
      await manager.query(
        `SELECT COUNT(*)::int AS total_tickets,
                COUNT(DISTINCT booking_reference)::int AS total_bookings
           FROM ticket
          WHERE trip_id = $1
            AND status = 'active'
            AND snapshot IS NOT NULL`,
        [tripId],
      ),
    )[0] ?? { total_tickets: 0, total_bookings: 0 };

    const totalTickets = Number(counts.total_tickets);
    const totalBookings = Number(counts.total_bookings);
    const nextStatus = totalTickets === 0 ? 'finished' : 'voiding';

    const updated = unwrap<TripCancellationRunRow>(
      await manager.query(
        `UPDATE trip_cancellation_run
            SET status = $2::text,
                total_tickets = $3,
                total_bookings = $4,
                total_affected_bookings = $4,
                finished_at = CASE WHEN $2::text = 'finished' THEN COALESCE(finished_at, now()) ELSE finished_at END,
                lease_owner = NULL,
                lease_until = NULL,
                next_attempt_at = now(),
                updated_at = now()
          WHERE cancellation_id = $1
         RETURNING *`,
        [cancellationId, nextStatus, totalTickets, totalBookings],
      ),
    )[0];

    return { run: updated, justFinished: totalTickets === 0 };
  }

  async processNextVoidChunk(
    ctx: TransactionContext,
    cancellationId: string,
  ): Promise<{
    run: TripCancellationRunRow;
    voidedPayloads: TripCancellationBookingVoidedPayloadV1[];
    moreRemaining: boolean;
    justFinished: boolean;
  }> {
    const manager = entityManagerOf(ctx);
    const run = unwrap<TripCancellationRunRow>(
      await manager.query(
        `SELECT * FROM trip_cancellation_run WHERE cancellation_id = $1 FOR UPDATE`,
        [cancellationId],
      ),
    )[0];
    if (!run) {
      throw new Error(`Missing cancellation run ${cancellationId}`);
    }
    if (run.status === 'discovering') {
      throw new Error(`Cancellation run ${cancellationId} is still discovering`);
    }

    const batchBookings = unwrap<{ booking_reference: string }>(
      await manager.query(
        `SELECT DISTINCT booking_reference
           FROM ticket
          WHERE trip_id = $1
            AND status = 'active'
            AND snapshot IS NOT NULL
          ORDER BY booking_reference ASC
          LIMIT $2`,
        [run.trip_id, VOID_CHUNK_BOOKINGS],
      ),
    ).map((row) => row.booking_reference);

    const voidedPayloads: TripCancellationBookingVoidedPayloadV1[] = [];

    if (batchBookings.length > 0) {
      const updatedTicketRows = unwrap<{ id: string }>(
        await manager.query(
          `UPDATE ticket
              SET status = 'voided',
                  status_reason = 'TRIP_CANCELLED_BY_ENR',
                  status_changed_at = now(),
                  voided_at = now(),
                  refund_status = 'pending',
                  refund_piastres = ((snapshot->>'farePiastres')::int + COALESCE(fee_share_piastres, 0)),
                  trip_cancellation_id = $3
            WHERE trip_id = $1
              AND booking_reference = ANY($2::uuid[])
              AND status = 'active'
              AND snapshot IS NOT NULL
           RETURNING id`,
          [run.trip_id, batchBookings, cancellationId],
        ),
      );

      if (updatedTicketRows.length > 0) {
        const voidedIds = updatedTicketRows.map((row) => row.id);
        const tickets = (
          await manager.getRepository(TicketEntity).find({
            where: { id: In(voidedIds) },
            order: { ticketNumber: 'ASC' },
          })
        ).filter(isIssued);

        const bookings = unwrap<{
          id: string;
          payment_reference: string | null;
          booking_code: string | null;
        }>(
          await manager.query(
            `SELECT id, payment_reference, booking_code
               FROM booking_draft
              WHERE id = ANY($1::uuid[])`,
            [batchBookings],
          ),
        );
        const bookingMeta = new Map(bookings.map((b) => [b.id, b]));

        const legStats = unwrap<{
          booking_reference: string;
          has_other_leg: boolean;
          other_leg_active: boolean;
        }>(
          await manager.query(
            `SELECT booking_reference,
                    bool_or(trip_id <> $2) AS has_other_leg,
                    bool_or(trip_id <> $2 AND status = 'active') AS other_leg_active
               FROM ticket
              WHERE booking_reference = ANY($1::uuid[])
              GROUP BY booking_reference`,
            [batchBookings, run.trip_id],
          ),
        );
        const legMeta = new Map(legStats.map((l) => [l.booking_reference, l]));

        const byBooking = new Map<string, IssuedTicket[]>();
        for (const ticket of tickets) {
          const group = byBooking.get(ticket.bookingReference);
          if (group) group.push(ticket);
          else byBooking.set(ticket.bookingReference, [ticket]);
        }

        for (const [bookingReference, group] of byBooking.entries()) {
          const meta = bookingMeta.get(bookingReference);
          const leg = legMeta.get(bookingReference);
          const first = group[0];
          const summaries: VoidedTicketSummaryV1[] = group.map((ticket) => {
            const fare = ticket.snapshot.farePiastres;
            const feeShare = ticket.feeSharePiastres ?? 0;
            const refund = ticket.refundPiastres ?? fare + feeShare;
            return {
              ticketId: ticket.id,
              ticketNumber: ticket.ticketNumber,
              passengerName: ticket.snapshot.passengerName,
              boardingStation: ticket.snapshot.boarding.name,
              alightingStation: ticket.snapshot.alighting.name,
              scheduledDeparture: ticket.snapshot.boarding.at,
              farePiastres: fare,
              feeSharePiastres: feeShare,
              refundPiastres: refund,
            };
          });
          voidedPayloads.push({
            cancellationId,
            tripId: run.trip_id,
            trainNumber: run.train_number,
            serviceDate: run.service_date,
            bookingReference,
            bookingCode:
              meta?.booking_code ?? first.snapshot.bookingCode ?? '',
            accountId: first.ownerId,
            paymentReference: meta?.payment_reference ?? '',
            reason: run.reason,
            isRoundTrip: Boolean(leg?.has_other_leg),
            otherLegValid: Boolean(leg?.other_leg_active),
            tickets: summaries,
            totalRefundPiastres: summaries.reduce(
              (sum, item) => sum + item.refundPiastres,
              0,
            ),
          });
        }
      }
    }

    const remainingRows = unwrap<{ exists: number }>(
      await manager.query(
        `SELECT 1 AS exists
           FROM ticket
          WHERE trip_id = $1
            AND status = 'active'
            AND snapshot IS NOT NULL
          LIMIT 1`,
        [run.trip_id],
      ),
    );
    const moreRemaining = remainingRows.length > 0;

    const refreshed = await this.recalculateRunCountsLocked(
      manager,
      run,
      !moreRemaining,
    );

    return {
      run: refreshed.run,
      voidedPayloads,
      moreRemaining,
      justFinished: refreshed.justFinished,
    };
  }

  async syncRefundProgress(
    ctx: TransactionContext,
    cancellationId: string,
  ): Promise<{ run: TripCancellationRunRow; justFinished: boolean } | null> {
    const manager = entityManagerOf(ctx);
    const run = unwrap<TripCancellationRunRow>(
      await manager.query(
        `SELECT * FROM trip_cancellation_run WHERE cancellation_id = $1 FOR UPDATE`,
        [cancellationId],
      ),
    )[0];
    if (!run) return null;

    return this.recalculateRunCountsLocked(
      manager,
      run,
      run.status === 'awaiting_refunds' || run.status === 'finished',
    );
  }

  async recordSeatsClosed(
    ctx: TransactionContext,
    payload: TripSeatsClosedPayloadV1,
  ): Promise<boolean> {
    const rows = unwrap<{ cancellation_id: string }>(
      await entityManagerOf(ctx).query(
        `UPDATE trip_cancellation_run
            SET seats_closed = true,
                updated_at = now()
          WHERE trip_id = $1
            AND cancellation_id = $2
         RETURNING cancellation_id`,
        [payload.tripId, payload.cancellationId],
      ),
    );
    return rows.length > 0;
  }

  async recordNotificationSent(
    ctx: TransactionContext,
    payload: TripCancellationNotifiedPayloadV1,
  ): Promise<boolean> {
    const manager = entityManagerOf(ctx);
    const inserted = unwrap<{ booking_reference: string }>(
      await manager.query(
        `INSERT INTO trip_cancellation_notified_booking (
           cancellation_id, booking_reference, notified_at
         )
         VALUES ($1, $2, $3)
         ON CONFLICT (cancellation_id, booking_reference) DO NOTHING
         RETURNING booking_reference`,
        [
          payload.cancellationId,
          payload.bookingReference,
          new Date(payload.notifiedAt),
        ],
      ),
    );
    if (inserted.length === 0) return false;

    await manager.query(
      `UPDATE trip_cancellation_run
          SET notified_bookings = (
                SELECT COUNT(*)::int
                  FROM trip_cancellation_notified_booking
                 WHERE cancellation_id = $1
              ),
              updated_at = now()
        WHERE cancellation_id = $1`,
      [payload.cancellationId],
    );
    return true;
  }

  async applyTripDelay(
    ctx: TransactionContext,
    payload: TripDelayedPayloadV1,
  ): Promise<{
    alreadyApplied: boolean;
    affectedBookings: BookingAffectedByDelayPayloadV1[];
    ticketsAffected: number;
  }> {
    const manager = entityManagerOf(ctx);
    const claimed = unwrap<{ trip_id: string }>(
      await manager.query(
        `INSERT INTO trip_delay_applied (trip_id, delay_sequence)
         VALUES ($1, $2)
         ON CONFLICT (trip_id, delay_sequence) DO NOTHING
         RETURNING trip_id`,
        [payload.tripId, payload.delaySequence],
      ),
    );
    if (claimed.length === 0) {
      return { alreadyApplied: true, affectedBookings: [], ticketsAffected: 0 };
    }

    const stopMap = new Map(
      payload.affectedStops.map((stop) => [stop.stationId, stop]),
    );

    const activeTickets = (
      await manager.getRepository(TicketEntity).find({
        where: { tripId: payload.tripId, status: 'active' },
        order: { ticketNumber: 'ASC' },
      })
    ).filter(isIssued);

    const affected: {
      ticket: IssuedTicket;
      boardingDelayMinutes: number;
      alightingDelayMinutes: number;
    }[] = [];

    for (const ticket of activeTickets) {
      const boardingStop = stopMap.get(ticket.snapshot.boarding.stationId);
      const alightingStop = stopMap.get(ticket.snapshot.alighting.stationId);
      const prevBoarding = ticket.boardingDelayMinutes ?? 0;
      const prevAlighting = ticket.alightingDelayMinutes ?? 0;
      const nextBoarding = Math.max(
        prevBoarding,
        boardingStop?.departureDelayMinutes ?? prevBoarding,
      );
      const nextAlighting = Math.max(
        prevAlighting,
        alightingStop?.arrivalDelayMinutes ?? prevAlighting,
      );

      if (nextBoarding === prevBoarding && nextAlighting === prevAlighting) {
        continue;
      }

      await manager.query(
        `UPDATE ticket
            SET boarding_delay_minutes = $2,
                alighting_delay_minutes = $3
          WHERE id = $1 AND status = 'active'`,
        [ticket.id, nextBoarding, nextAlighting],
      );

      affected.push({
        ticket,
        boardingDelayMinutes: nextBoarding,
        alightingDelayMinutes: nextAlighting,
      });
    }

    if (affected.length === 0) {
      return { alreadyApplied: false, affectedBookings: [], ticketsAffected: 0 };
    }

    const bookingIds = [
      ...new Set(affected.map((entry) => entry.ticket.bookingReference)),
    ];
    const drafts = unwrap<{ id: string; booking_code: string | null }>(
      await manager.query(
        `SELECT id, booking_code FROM booking_draft WHERE id = ANY($1::uuid[])`,
        [bookingIds],
      ),
    );
    const codeByBooking = new Map(drafts.map((d) => [d.id, d.booking_code ?? '']));

    const grouped = new Map<
      string,
      {
        accountId: string;
        bookingCode: string;
        tickets: DelayedTicketSummaryV1[];
      }
    >();

    for (const item of affected) {
      const { ticket, boardingDelayMinutes, alightingDelayMinutes } = item;
      const effectiveBoarding = civilDateTimeOf(
        new Date(ticket.departsAt.getTime() + boardingDelayMinutes * 60_000),
      );
      const effectiveAlighting = civilDateTimeOf(
        new Date(ticket.arrivesAt.getTime() + alightingDelayMinutes * 60_000),
      );
      const summary: DelayedTicketSummaryV1 = {
        ticketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
        passengerName: ticket.snapshot.passengerName,
        boardingStation: ticket.snapshot.boarding.name,
        alightingStation: ticket.snapshot.alighting.name,
        scheduledBoarding: ticket.snapshot.boarding.at,
        effectiveBoarding,
        scheduledAlighting: ticket.snapshot.alighting.at,
        effectiveAlighting,
        boardingDelayMinutes,
        alightingDelayMinutes,
        freeCancellationOpen: boardingDelayMinutes >= 60,
      };
      const existing = grouped.get(ticket.bookingReference);
      if (existing) {
        existing.tickets.push(summary);
      } else {
        grouped.set(ticket.bookingReference, {
          accountId: ticket.ownerId,
          bookingCode:
            codeByBooking.get(ticket.bookingReference) ||
            ticket.snapshot.bookingCode ||
            '',
          tickets: [summary],
        });
      }
    }

    const affectedBookings: BookingAffectedByDelayPayloadV1[] = [];
    for (const [bookingReference, group] of grouped.entries()) {
      affectedBookings.push({
        tripId: payload.tripId,
        trainNumber: payload.trainNumber,
        serviceDate: payload.serviceDate,
        delaySequence: payload.delaySequence,
        bookingReference,
        bookingCode: group.bookingCode,
        accountId: group.accountId,
        deltaMinutes: payload.deltaMinutes,
        reason: payload.reason,
        tickets: group.tickets,
      });
    }

    return {
      alreadyApplied: false,
      affectedBookings,
      ticketsAffected: affected.length,
    };
  }

  private async recalculateRunCountsLocked(
    manager: EntityManager,
    run: TripCancellationRunRow,
    voidingComplete: boolean,
  ): Promise<{ run: TripCancellationRunRow; justFinished: boolean }> {
    const stats = unwrap<{
      voided_tickets: number;
      refunded_count: number;
      failed_count: number;
      voided_bookings: number;
    }>(
      await manager.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'voided')::int AS voided_tickets,
                COUNT(*) FILTER (WHERE status = 'voided' AND refund_status = 'refunded')::int AS refunded_count,
                COUNT(*) FILTER (WHERE status = 'voided' AND refund_status = 'failed')::int AS failed_count,
                COUNT(DISTINCT booking_reference) FILTER (WHERE status = 'voided')::int AS voided_bookings
           FROM ticket
          WHERE trip_cancellation_id = $1`,
        [run.cancellation_id],
      ),
    )[0] ?? {
      voided_tickets: 0,
      refunded_count: 0,
      failed_count: 0,
      voided_bookings: 0,
    };

    const voidedTickets = Number(stats.voided_tickets);
    const refundedCount = Number(stats.refunded_count);
    const failedCount = Number(stats.failed_count);
    const voidedBookings = Number(stats.voided_bookings);
    const alreadyFinished = run.status === 'finished';

    const allRefundsSettled = refundedCount + failedCount >= voidedTickets;
    const nextStatus =
      voidingComplete && allRefundsSettled
        ? 'finished'
        : voidingComplete
          ? 'awaiting_refunds'
          : 'voiding';

    const justFinished = !alreadyFinished && nextStatus === 'finished';

    const updated = unwrap<TripCancellationRunRow>(
      await manager.query(
        `UPDATE trip_cancellation_run
            SET status = $2::text,
                voided_tickets = $3,
                refunded_count = $4,
                failed_count = $5,
                total_affected_bookings = GREATEST(COALESCE(total_affected_bookings, 0), $6),
                finished_at = CASE WHEN $2::text = 'finished' THEN COALESCE(finished_at, now()) ELSE finished_at END,
                lease_owner = NULL,
                lease_until = NULL,
                next_attempt_at = now(),
                updated_at = now()
          WHERE cancellation_id = $1
         RETURNING *`,
        [
          run.cancellation_id,
          nextStatus,
          voidedTickets,
          refundedCount,
          failedCount,
          voidedBookings,
        ],
      ),
    )[0];

    return { run: updated, justFinished };
  }

  async findOverdueCancellationRuns(thresholds?: {
    discoveringOverdueSeconds?: number;
    awaitingRefundsOverdueSeconds?: number;
  }): Promise<TripCancellationRunRow[]> {
    const discoveringSec =
      thresholds?.discoveringOverdueSeconds ?? OPS2_DISCOVERING_OVERDUE_SECONDS;
    const awaitingRefundsSec =
      thresholds?.awaitingRefundsOverdueSeconds ??
      OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS;

    return unwrap<TripCancellationRunRow>(
      await this.tickets.query(
        `SELECT *
           FROM trip_cancellation_run
          WHERE parked_at IS NULL
            AND (lease_until IS NULL OR lease_until < now())
            AND (
              (status IN ('discovering', 'voiding')
                AND updated_at <= now() - ($1 || ' seconds')::interval)
              OR (status = 'awaiting_refunds'
                AND updated_at <= now() - ($2 || ' seconds')::interval)
            )
          ORDER BY updated_at ASC
          LIMIT 25`,
        [discoveringSec, awaitingRefundsSec],
      ),
    );
  }

  async recordSweepFailureAndMaybePark(
    cancellationId: string,
    maxAttempts: number,
    error: string,
  ): Promise<{
    parked: boolean;
    attempts: number;
    status: string;
  } | null> {
    const rows = unwrap<{
      parked: boolean;
      attempts: number;
      status: string;
    }>(
      await this.tickets.query(
        `UPDATE trip_cancellation_run
            SET sweep_attempts = sweep_attempts + 1,
                last_sweep_error = $3,
                parked_at = CASE
                  WHEN sweep_attempts + 1 >= $2 THEN COALESCE(parked_at, now())
                  ELSE parked_at
                END,
                parked_reason = CASE
                  WHEN sweep_attempts + 1 >= $2 THEN $3
                  ELSE parked_reason
                END,
                lease_owner = NULL,
                lease_until = NULL,
                updated_at = now()
          WHERE cancellation_id = $1
            AND parked_at IS NULL
         RETURNING (parked_at IS NOT NULL) AS parked,
                   sweep_attempts AS attempts,
                   status`,
        [cancellationId, maxAttempts, error],
      ),
    );
    return rows[0] ?? null;
  }

  async unparkCancellationRun(cancellationId: string): Promise<{
    cancellationId: string;
    status: string;
    parkedReason: string | null;
  } | null> {
    const rows = unwrap<{
      cancellationId: string;
      status: string;
      parkedReason: string | null;
    }>(
      await this.tickets.query(
        `UPDATE trip_cancellation_run
            SET parked_at = NULL,
                parked_reason = NULL,
                sweep_attempts = 0,
                next_attempt_at = now(),
                lease_owner = NULL,
                lease_until = NULL,
                updated_at = now()
          WHERE cancellation_id = $1
            AND parked_at IS NOT NULL
         RETURNING cancellation_id AS "cancellationId",
                   status,
                   parked_reason AS "parkedReason"`,
        [cancellationId],
      ),
    );
    return rows[0] ?? null;
  }

  async listParkedCancellationRuns(limit = 100): Promise<ParkedSagaSummary[]> {
    return unwrap<ParkedSagaSummary>(
      await this.tickets.query(
        `SELECT 'trip_cancellation_run' AS "targetType",
                cancellation_id AS "targetId",
                status AS "flowState",
                status AS "sagaStep",
                sweep_attempts::int AS attempts,
                to_char(parked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "parkedAt",
                COALESCE(parked_reason, '') AS "parkedReason",
                '' AS "accountId"
           FROM trip_cancellation_run
          WHERE parked_at IS NOT NULL
          ORDER BY parked_at DESC
          LIMIT $1`,
        [limit],
      ),
    );
  }
}

function toProgress(row: TripCancellationRunRow): BookingTripCancellationProgress {
  const voidedTickets = Number(row.voided_tickets);
  const refundedCount = Number(row.refunded_count);
  const failedCount = Number(row.failed_count);
  const finished = row.status === 'finished';
  const pendingCount = Math.max(0, voidedTickets - refundedCount - failedCount);

  return {
    cancellationId: row.cancellation_id,
    tripId: row.trip_id,
    status: row.status,
    totalTickets:
      row.total_tickets === null ? undefined : Number(row.total_tickets),
    totalBookings:
      row.total_bookings === null ? undefined : Number(row.total_bookings),
    voidedTickets,
    refundedCount,
    pendingCount,
    failedCount,
    notifiedBookings: Number(row.notified_bookings),
    totalAffectedBookings:
      row.total_affected_bookings === null
        ? undefined
        : Number(row.total_affected_bookings),
    seatsClosed: Boolean(row.seats_closed),
    finished,
    reason: row.reason,
    cancelledAt: new Date(row.cancelled_at).toISOString(),
    finishedAt: row.finished_at
      ? new Date(row.finished_at).toISOString()
      : undefined,
  };
}

function unwrap<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}
