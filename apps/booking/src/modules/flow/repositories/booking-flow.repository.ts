import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type {
  HoldSeatAssignment,
  QuotedLeg,
  SettlementOutcome,
  TravelClass,
} from '@app/contracts';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import type {
  BookingReconciliationRecord,
  ParkedSagaSummary,
  SagaSweepAuditEntry,
} from '@app/contracts';

import {
  SAGA_AWAITING_PAYMENT_MARGIN_SECONDS,
  SAGA_CONFIRMING_OVERDUE_SECONDS,
  SAGA_PRE_PAYMENT_OVERDUE_SECONDS,
  SAGA_REFUND_PENDING_OVERDUE_SECONDS,
  SAGA_REFUNDING_OVERDUE_SECONDS,
  SAGA_SWEEP_LOCK_ID,
} from '../../../config/saga-sweeper.settings.js';
import {
  BookingDraftEntity,
  type BookingFlowState,
  type BookingHoldIntent,
  type SettledSeat,
} from '../../draft/entities/booking-draft.entity.js';
import { TicketEntity } from '../entities/ticket.entity.js';
import type { BookingPrice } from '../booking-total.js';

/** A flow the resume worker has leased, with the step it stopped on. */
export type LeasedFlow = {
  id: string;
  flowState: BookingFlowState;
};

export type OverdueBookingFlowRow = {
  id: string;
  flowState: BookingFlowState;
  sagaStep: string | null;
  compensationStatus: string;
  paymentSucceededAt: Date | null;
  sagaAttempts: number;
  resumeAttempts: number;
  compensationAttempts: number;
  compensationLastError: string | null;
};

/** Flows that still hold, or are about to hold, their seats. */
const LIVE_STATES: readonly BookingFlowState[] = [
  'quote_pending',
  'price_locked',
  'hold_pending',
  'seats_held',
  'payment_starting',
  'awaiting_payment',
];

/** States from which a traveller action can still move the flow. */
const HELD_STATES: readonly BookingFlowState[] = [
  'seats_held',
  'payment_starting',
  'awaiting_payment',
];

const LEASE_SECONDS = 20;
const CLAIM_LIMIT = 20;

const COMPENSATION_GUARD = `payment_succeeded_at IS NULL
  AND flow_state IN ('failed', 'expired', 'abandoned')
  AND compensation_status = 'pending'`;

/**
 * Every write the checkout flow makes to booking_draft. Conditional updates
 * return the rows they changed, so the service can tell a transition it won
 * from one another request already made.
 */
@Injectable()
export class BookingFlowRepository {
  constructor(
    @InjectRepository(BookingDraftEntity)
    private readonly drafts: Repository<BookingDraftEntity>,
    @InjectRepository(TicketEntity)
    private readonly ticketRepository: Repository<TicketEntity>,
  ) {}

  findById(id: string): Promise<BookingDraftEntity | null> {
    return this.drafts.findOne({ where: { id } });
  }

  /**
   * A saga charged longer ago than `olderThanSeconds` without reaching a
   * terminal outcome. Uses `idx_booking_draft_charged_unsettled`.
   */
  async findChargedWithoutOutcome(
    olderThanSeconds: number,
  ): Promise<{ id: string; sagaStep: string }[]> {
    const rows = (await this.drafts.query(
      `SELECT id, saga_step AS "sagaStep"
         FROM booking_draft
        WHERE payment_succeeded_at IS NOT NULL
          AND flow_state NOT IN ('confirmed', 'refunded')
          AND payment_succeeded_at <= now() - ($1 || ' seconds')::interval
        ORDER BY payment_succeeded_at`,
      [olderThanSeconds],
    )) as { id: string; sagaStep: string | null }[];
    return rows.map((row) => ({ id: row.id, sagaStep: row.sagaStep ?? '' }));
  }

  /** The traveller's tickets, if the confirm step has issued any yet. */
  findTickets(bookingReference: string): Promise<TicketEntity[]> {
    return this.ticketRepository.find({
      where: { bookingReference },
      order: { ticketNumber: 'ASC' },
    });
  }

  findByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
  ): Promise<BookingDraftEntity | null> {
    return this.drafts.findOne({ where: { userId, idempotencyKey } });
  }

  /**
   * The unique (user_id, idempotency_key) index makes a concurrent duplicate a
   * no-op, so both requests end up on the same booking.
   */
  async startFlow(input: {
    id: string;
    userId: string;
    idempotencyKey: string;
    correlationId: string;
    holdIntent: BookingHoldIntent;
  }): Promise<void> {
    await this.drafts
      .createQueryBuilder()
      .insert()
      .into(BookingDraftEntity)
      .values({
        id: input.id,
        userId: input.userId,
        status: 'PENDING',
        flowState: 'quote_pending',
        idempotencyKey: input.idempotencyKey,
        correlationId: input.correlationId,
        holdIntent: input.holdIntent,
        resumeNextAttemptAt: new Date(),
      })
      .orIgnore()
      .execute();
  }

  /** Locks the price (BR-30): a later fare change never reaches this booking. */
  async lockPrice(
    id: string,
    price: BookingPrice,
    quotedLegs: QuotedLeg[],
    travelClass: TravelClass | undefined,
  ): Promise<boolean> {
    return this.transition(id, ['quote_pending'], {
      flowState: 'price_locked',
      fareTotalPiastres: price.fareTotalPiastres,
      bookingFeePiastres: price.bookingFeePiastres,
      totalPiastres: price.totalPiastres,
      quotedLegs,
      travelClass: travelClass ?? null,
    });
  }

  async beginHold(id: string): Promise<boolean> {
    return this.transition(id, ['price_locked'], { flowState: 'hold_pending' });
  }

  /** Records the hold inventory granted, or marks it already gone. */
  async recordHold(
    id: string,
    expiresAt: Date,
    expired: boolean,
  ): Promise<boolean> {
    return this.transition(
      id,
      ['hold_pending'],
      expired
        ? {
            flowState: 'expired',
            expiresAt,
            compensationStatus: 'pending',
            compensationNextAttemptAt: new Date(),
          }
        : { flowState: 'seats_held', expiresAt, compensationStatus: 'none' },
    );
  }

  /** Nothing is held before the hold step, so nothing needs compensating. */
  async failBeforeHold(id: string): Promise<boolean> {
    return this.transition(id, ['quote_pending', 'price_locked'], {
      flowState: 'failed',
      status: 'FAILED',
      compensationStatus: 'none',
      resumeNextAttemptAt: null,
    });
  }

  /** A hold was granted and then refused; its seats must go back. */
  async failAfterHold(id: string): Promise<boolean> {
    return this.transition(id, ['hold_pending'], {
      flowState: 'failed',
      status: 'FAILED',
      compensationStatus: 'pending',
      compensationNextAttemptAt: new Date(),
      resumeNextAttemptAt: null,
    });
  }

  /** Acceptance is recorded once, with its time; the server is the guard. */
  async acceptTerms(id: string, now: Date): Promise<boolean> {
    const result = await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({ termsAcceptedAt: now, updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('flow_state = :state', { state: 'seats_held' })
      .andWhere('expires_at > now()')
      .andWhere('terms_accepted_at IS NULL')
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** Payment may only start on a live hold whose terms were accepted. */
  async beginPayment(id: string): Promise<boolean> {
    const result = await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        flowState: 'payment_starting',
        paymentAttempted: true,
        resumeNextAttemptAt: () => 'now()',
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere('flow_state = :state', { state: 'seats_held' })
      .andWhere('expires_at > now()')
      .andWhere('terms_accepted_at IS NOT NULL')
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /**
   * The charge exists; whether the traveller may still pay for it depends on
   * the hold, which may have run out while payment was starting.
   */
  async recordPaymentStarted(
    id: string,
    paymentReference: string,
    clientSecret?: string,
  ): Promise<BookingFlowState | null> {
    const started = await this.transition(
      id,
      ['payment_starting'],
      {
        paymentReference,
        paymentClientSecret: clientSecret ?? null,
        flowState: 'awaiting_payment',
        resumeNextAttemptAt: null,
      },
      'expires_at > now()',
    );
    if (started) return 'awaiting_payment';

    const expired = await this.transition(id, ['payment_starting'], {
      paymentReference,
      paymentClientSecret: null,
      flowState: 'expired',
      compensationStatus: 'pending',
      compensationNextAttemptAt: new Date(),
      resumeNextAttemptAt: null,
    });
    if (expired) return 'expired';

    // Already terminal: keep the reference so compensation can cancel it.
    await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({ paymentReference, updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('payment_reference IS NULL')
      .execute();
    return null;
  }

  async findCancelledTripIds(tripIds: readonly string[]): Promise<string[]> {
    const unique = [...new Set(tripIds.filter(Boolean))];
    if (unique.length === 0) return [];
    const rows = unwrapQueryResult<{ trip_id: string }>(
      await this.drafts.manager.query(
        `SELECT trip_id FROM cancelled_trip WHERE trip_id = ANY($1::uuid[])`,
        [unique],
      ),
    );
    return rows.map((row) => row.trip_id);
  }

  /** Marks an uncharged pre-payment booking failed because ENR cancelled a leg. */
  async failForCancelledTrip(id: string): Promise<boolean> {
    return this.transition(
      id,
      [
        'quote_pending',
        'price_locked',
        'hold_pending',
        'seats_held',
        'payment_starting',
        'awaiting_payment',
      ],
      {
        flowState: 'failed',
        status: 'CANCELLED',
        compensationStatus: 'pending',
        compensationNextAttemptAt: new Date(),
        resumeNextAttemptAt: null,
        paymentClientSecret: null,
        cancellationReasonKey: 'REASON_TRIP_CANCELLED_BY_ENR',
      },
      'payment_succeeded_at IS NULL',
    );
  }

  /** Transitions a confirming booking straight to full refund after ENR cancels a leg. */
  async abortConfirmationForCancelledTrip(
    ctx: TransactionContext,
    id: string,
  ): Promise<boolean> {
    const rows = unwrapQueryResult<{ id: string }>(
      await entityManagerOf(ctx).query(
        `UPDATE booking_draft
            SET flow_state = 'refunding',
                saga_step = 'refunding',
                settlement_outcome = 'no_seats',
                cancellation_reason_key = 'REASON_TRIP_CANCELLED_BY_ENR',
                saga_attempts = 0,
                resume_next_attempt_at = now(),
                updated_at = now()
          WHERE id = $1
            AND flow_state = 'confirming'
            AND tickets_issued_at IS NULL
         RETURNING id`,
        [id],
      ),
    );
    return rows.length > 0;
  }

  /**
   * Transitions in-flight drafts referencing `tripId` when ENR cancels the trip:
   * - pre-payment drafts become `failed` with pending hold/intent compensation
   * - confirming drafts without issued tickets become `refunding` (full refund)
   */
  async abortDraftsForCancelledTrip(
    ctx: TransactionContext,
    tripId: string,
  ): Promise<{ failedPrePaymentIds: string[]; refundedConfirmingIds: string[] }> {
    const manager = entityManagerOf(ctx);
    const legMatch = `EXISTS (
      SELECT 1
        FROM jsonb_array_elements(COALESCE(hold_intent->'legs', '[]'::jsonb)) AS leg
       WHERE (leg->>'tripId')::uuid = $1
    )`;

    const failedRows = unwrapQueryResult<{ id: string }>(
      await manager.query(
        `UPDATE booking_draft
            SET flow_state = 'failed',
                status = 'CANCELLED',
                compensation_status = 'pending',
                compensation_next_attempt_at = now(),
                resume_next_attempt_at = NULL,
                payment_client_secret = NULL,
                cancellation_reason_key = 'REASON_TRIP_CANCELLED_BY_ENR',
                updated_at = now()
          WHERE ${legMatch}
            AND flow_state IN (
              'quote_pending',
              'price_locked',
              'hold_pending',
              'seats_held',
              'payment_starting',
              'awaiting_payment'
            )
            AND payment_succeeded_at IS NULL
         RETURNING id`,
        [tripId],
      ),
    );

    const refundedRows = unwrapQueryResult<{ id: string }>(
      await manager.query(
        `UPDATE booking_draft
            SET flow_state = 'refunding',
                saga_step = 'refunding',
                settlement_outcome = 'no_seats',
                cancellation_reason_key = 'REASON_TRIP_CANCELLED_BY_ENR',
                saga_attempts = 0,
                resume_next_attempt_at = now(),
                updated_at = now()
          WHERE ${legMatch}
            AND flow_state = 'confirming'
            AND tickets_issued_at IS NULL
         RETURNING id`,
        [tripId],
      ),
    );

    return {
      failedPrePaymentIds: failedRows.map((row) => row.id),
      refundedConfirmingIds: refundedRows.map((row) => row.id),
    };
  }

  /**
   * One guarded UPDATE both starts the saga and stands its own compensation
   * down: a late-expiring hold the worker was about to release must not be
   * released once the saga owns settling it.
   */
  async beginConfirming(input: {
    bookingReference: string;
    paymentEventId: string;
    paymentReference: string;
    amountPiastres: number;
    currency: string;
  }): Promise<boolean> {
    if (input.currency !== 'EGP') return false;
    const tripCancelledPredicate = `EXISTS (
      SELECT 1 FROM cancelled_trip ct
      WHERE EXISTS (
        SELECT 1
          FROM jsonb_array_elements(COALESCE(booking_draft.hold_intent->'legs', '[]'::jsonb)) AS leg
         WHERE (leg->>'tripId')::uuid = ct.trip_id
      )
    )`;
    const result = await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        flowState: () =>
          `CASE WHEN flow_state = 'abandoned' OR ${tripCancelledPredicate} THEN 'refunding' ELSE 'confirming' END`,
        paymentSucceededAt: () => 'now()',
        paymentEventId: input.paymentEventId,
        paymentReference: input.paymentReference,
        paymentClientSecret: null,
        chargeCancelled: false,
        // A late settlement can reacquire seats; the saga must verify its own cleanup.
        holdReleased: false,
        sagaStep: () =>
          `CASE WHEN flow_state = 'abandoned' OR ${tripCancelledPredicate} THEN 'refunding' ELSE 'payment_recorded' END`,
        settlementOutcome: () =>
          `CASE WHEN flow_state = 'abandoned' OR ${tripCancelledPredicate} THEN 'no_seats' ELSE NULL END`,
        cancellationReasonKey: () =>
          `CASE WHEN ${tripCancelledPredicate} THEN 'REASON_TRIP_CANCELLED_BY_ENR' ELSE cancellation_reason_key END`,
        sagaAttempts: 0,
        resumeNextAttemptAt: () => 'now()',
        compensationStatus: 'none',
        compensationNextAttemptAt: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id: input.bookingReference })
      .andWhere(
        "flow_state IN ('awaiting_payment', 'seats_held', 'payment_starting', 'expired', 'abandoned')",
      )
      .andWhere('payment_succeeded_at IS NULL')
      .andWhere('total_piastres = :amount', { amount: input.amountPiastres })
      .andWhere(
        '(payment_reference IS NULL OR payment_reference = :reference)',
        {
          reference: input.paymentReference,
        },
      )
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** Reconciles an unrecorded charge discovered on Stripe; accepts all pre-confirm flow states. */
  async reconcileBeginConfirming(input: {
    bookingReference: string;
    paymentEventId: string;
    paymentReference: string;
    amountPiastres: number;
    currency: string;
  }): Promise<boolean> {
    if (input.currency !== 'EGP') return false;
    const tripCancelledPredicate = `EXISTS (
      SELECT 1 FROM cancelled_trip ct
      WHERE EXISTS (
        SELECT 1
          FROM jsonb_array_elements(COALESCE(booking_draft.hold_intent->'legs', '[]'::jsonb)) AS leg
         WHERE (leg->>'tripId')::uuid = ct.trip_id
      )
    )`;
    const result = await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        flowState: () =>
          `CASE WHEN flow_state = 'abandoned' OR ${tripCancelledPredicate} THEN 'refunding' ELSE 'confirming' END`,
        paymentSucceededAt: () => 'now()',
        paymentEventId: input.paymentEventId,
        paymentReference: input.paymentReference,
        paymentClientSecret: null,
        chargeCancelled: false,
        holdReleased: false,
        parkedAt: null,
        parkedReason: null,
        sagaStep: () =>
          `CASE WHEN flow_state = 'abandoned' OR ${tripCancelledPredicate} THEN 'refunding' ELSE 'payment_recorded' END`,
        settlementOutcome: () =>
          `CASE WHEN flow_state = 'abandoned' OR ${tripCancelledPredicate} THEN 'no_seats' ELSE NULL END`,
        cancellationReasonKey: () =>
          `CASE WHEN ${tripCancelledPredicate} THEN 'REASON_TRIP_CANCELLED_BY_ENR' ELSE cancellation_reason_key END`,
        sagaAttempts: 0,
        resumeNextAttemptAt: () => 'now()',
        compensationStatus: 'none',
        compensationNextAttemptAt: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id: input.bookingReference })
      .andWhere(
        "flow_state IN ('quote_pending', 'price_locked', 'hold_pending', 'awaiting_payment', 'seats_held', 'payment_starting', 'expired', 'abandoned')",
      )
      .andWhere('payment_succeeded_at IS NULL')
      .andWhere('hold_intent IS NOT NULL')
      .andWhere('passenger_snapshot IS NOT NULL')
      .andWhere('NOT charge_cancelled')
      .andWhere('total_piastres = :amount', { amount: input.amountPiastres })
      .andWhere(
        '(payment_reference IS NULL OR payment_reference = :reference)',
        {
          reference: input.paymentReference,
        },
      )
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** Records inventory's decision before anything is issued from it. */
  async recordSettlement(
    id: string,
    outcome: SettlementOutcome,
    assignments: readonly HoldSeatAssignment[],
    seatsChanged: boolean,
  ): Promise<boolean> {
    const settledSeats: SettledSeat[] = assignments.map((assignment) => ({
      passengerRef: assignment.passengerRef,
      tripId: assignment.tripId,
      coachNumber: assignment.coachNumber,
      seatNumber: assignment.seatNumber,
      tripSeatId: assignment.tripSeatId,
      outcome: assignment.outcome,
      label: assignment.label,
    }));

    return this.transition(
      id,
      ['confirming'],
      {
        settlementOutcome: settlementOutcomeColumnOf(outcome),
        settledSeats,
        seatsChanged,
        sagaStep: 'settled',
        sagaAttempts: 0,
      },
      "saga_step = 'payment_recorded'",
    );
  }

  /** Issues once: guarded on the step and on tickets never having been issued. */
  async lockForConfirmation(
    ctx: TransactionContext,
    id: string,
  ): Promise<boolean> {
    const rows = await entityManagerOf(ctx).query(
      `SELECT id FROM booking_draft WHERE id = $1 AND flow_state = 'confirming'
        AND saga_step = 'settled' AND settlement_outcome IN ('sold', 'reallocated')
        AND tickets_issued_at IS NULL FOR UPDATE`,
      [id],
    );
    return unwrapQueryResult<{ id: string }>(rows).length > 0;
  }

  async confirm(ctx: TransactionContext, id: string): Promise<boolean> {
    const result = (await entityManagerOf(ctx).query(
      `UPDATE booking_draft
          SET flow_state = 'confirmed', status = 'CONFIRMED',
              tickets_issued_at = now(), saga_step = 'confirmed',
               payment_client_secret = NULL, resume_next_attempt_at = NULL,
               saga_attempts = 0, updated_at = now()
         WHERE id = $1 AND flow_state = 'confirming' AND saga_step = 'settled'
           AND settlement_outcome IN ('sold', 'reallocated') AND tickets_issued_at IS NULL
        RETURNING id`,
      [id],
    )) as { id: string }[];
    return unwrapQueryResult<{ id: string }>(result).length > 0;
  }

  /** No seat was left after settlement: the whole charge must come back. */
  async beginRefunding(id: string): Promise<boolean> {
    return this.transition(
      id,
      ['confirming'],
      {
        flowState: 'refunding',
        sagaStep: 'refunding',
        sagaAttempts: 0,
      },
      "settlement_outcome = 'no_seats' AND saga_step = 'settled'",
    );
  }

  async recordRefund(
    ctx: TransactionContext,
    id: string,
    reference: string,
  ): Promise<boolean> {
    const result = (await entityManagerOf(ctx).query(
      `UPDATE booking_draft
          SET flow_state = 'refunded', status = 'CANCELLED',
              refund_reference = $2, refunded_at_cairo_date = $3,
               saga_step = 'refunded', payment_client_secret = NULL,
               resume_next_attempt_at = NULL, saga_attempts = 0, updated_at = now()
         WHERE id = $1 AND flow_state = 'refunding' AND NOT charge_cancelled
           AND settlement_outcome = 'no_seats'
        RETURNING id`,
      [id, reference, null],
    )) as { id: string }[];
    return unwrapQueryResult<{ id: string }>(result).length > 0;
  }

  async markRefundPending(id: string, refundId: string): Promise<boolean> {
    const result = await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        sagaStep: 'refund_pending',
        refundReference: refundId,
        resumeNextAttemptAt: () =>
          `now() + interval '${SAGA_REFUND_PENDING_OVERDUE_SECONDS} seconds'`,
        sagaAttempts: 0,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere('flow_state = :fs', { fs: 'refunding' })
      .andWhere('saga_step = :ss', { ss: 'refunding' })
      .andWhere("settlement_outcome = 'no_seats'")
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async recordRefundOutcome(
    ctx: TransactionContext,
    id: string,
    input: {
      status: 'refunded' | 'failed';
      refundId?: string | null;
      refundedAtCairoDate?: string;
      failureCode?: string | null;
      reconciled?: boolean;
    },
  ): Promise<boolean> {
    if (input.status === 'refunded') {
      const allowedSteps = input.reconciled
        ? "('refund_pending', 'refunding', 'refund_failed')"
        : "('refund_pending', 'refunding')";
      const result = (await entityManagerOf(ctx).query(
        `UPDATE booking_draft
            SET flow_state = 'refunded', status = 'CANCELLED',
                refund_reference = COALESCE($2, refund_reference),
                refunded_at_cairo_date = $3,
                refund_failure_code = NULL,
                saga_step = 'refunded', payment_client_secret = NULL,
                resume_next_attempt_at = NULL, saga_attempts = 0, updated_at = now()
          WHERE id = $1 AND flow_state = 'refunding'
            AND saga_step IN ${allowedSteps}
            AND NOT charge_cancelled
            AND settlement_outcome = 'no_seats'
            AND (refund_reference IS NULL OR refund_reference = $2)
         RETURNING id`,
        [id, input.refundId ?? null, input.refundedAtCairoDate ?? null],
      )) as { id: string }[];
      return unwrapQueryResult<{ id: string }>(result).length > 0;
    }
    const result = (await entityManagerOf(ctx).query(
      `UPDATE booking_draft
          SET saga_step = 'refund_failed',
              refund_failure_code = $2,
              resume_next_attempt_at = NULL,
              updated_at = now()
        WHERE id = $1 AND flow_state = 'refunding'
          AND saga_step IN ('refund_pending', 'refund_failed', 'refunding', 'refunded')
          AND (refund_reference IS NULL OR refund_reference = $3)
        RETURNING id`,
      [id, input.failureCode ?? null, input.refundId ?? null],
    )) as { id: string }[];
    return unwrapQueryResult<{ id: string }>(result).length > 0;
  }

  async abandon(id: string): Promise<boolean> {
    return this.transition(id, HELD_STATES, {
      flowState: 'abandoned',
      status: 'CANCELLED',
      compensationStatus: 'pending',
      compensationNextAttemptAt: new Date(),
      resumeNextAttemptAt: null,
      paymentClientSecret: null,
    });
  }

  /** Expires one flow whose hold has run out. */
  async expireIfDue(id: string): Promise<boolean> {
    return this.transition(
      id,
      HELD_STATES,
      {
        flowState: 'expired',
        compensationStatus: 'pending',
        compensationNextAttemptAt: new Date(),
        resumeNextAttemptAt: null,
        paymentClientSecret: null,
      },
      'expires_at <= now()',
    );
  }

  /** Expires every flow whose hold has run out, leaving awaiting_payment the safety margin. */
  async expireAllDue(
    awaitingPaymentMarginSeconds: number = SAGA_AWAITING_PAYMENT_MARGIN_SECONDS,
  ): Promise<string[]> {
    const rows = await this.expireOverdueFlows(awaitingPaymentMarginSeconds);
    return rows.map((row) => row.id);
  }

  async expireOverdueFlows(
    awaitingPaymentMarginSeconds: number = SAGA_AWAITING_PAYMENT_MARGIN_SECONDS,
  ): Promise<Array<{ id: string; flowStateBefore: BookingFlowState }>> {
    const rawResult = await this.drafts.query(
      `WITH target AS (
         SELECT id, flow_state AS flow_state_before
           FROM booking_draft
          WHERE parked_at IS NULL
            AND payment_succeeded_at IS NULL
            AND (
              (flow_state IN ('seats_held', 'payment_starting') AND expires_at <= now())
              OR (flow_state = 'awaiting_payment' AND expires_at <= now() - ($1 || ' seconds')::interval)
            )
          FOR UPDATE SKIP LOCKED
       )
       UPDATE booking_draft draft
          SET flow_state = 'expired',
              compensation_status = 'pending',
              compensation_next_attempt_at = now(),
              resume_next_attempt_at = NULL,
              payment_client_secret = NULL,
              updated_at = now()
         FROM target
        WHERE draft.id = target.id
       RETURNING draft.id AS "id", target.flow_state_before AS "flowStateBefore"`,
      [awaitingPaymentMarginSeconds],
    );
    return unwrapQueryResult<{
      id: string;
      flowStateBefore: BookingFlowState;
    }>(rawResult);
  }

  /** Expires the flows holding a hold inventory says is gone. */
  async expireByHoldId(holdId: string): Promise<string[]> {
    const result = await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        flowState: 'expired',
        compensationStatus: 'pending',
        compensationNextAttemptAt: () => 'now()',
        resumeNextAttemptAt: null,
        paymentClientSecret: null,
        updatedAt: () => 'now()',
      })
      .where('hold_id = :holdId', { holdId })
      .andWhere('flow_state IN (:...states)', { states: HELD_STATES })
      .returning('id')
      .execute();
    return idsOf(result.raw);
  }

  /** An extension only ever moves the expiry later. */
  async extendExpiry(holdId: string, expiresAt: Date): Promise<void> {
    await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({ expiresAt, updatedAt: () => 'now()' })
      .where('hold_id = :holdId', { holdId })
      .andWhere('flow_state IN (:...states)', { states: HELD_STATES })
      .andWhere('(expires_at IS NULL OR expires_at < :expiresAt)', {
        expiresAt,
      })
      .execute();
  }

  /**
   * A passenger already travelling on one of these trains is named (BR-57).
   * A concurrent duplicate of this very submission is not another booking.
   */
  async findPassengerAlreadyBooked(input: {
    userId: string;
    idempotencyKey: string;
    passengerIds: readonly string[];
    tripIds: readonly string[];
  }): Promise<string | null> {
    // A set-returning function cannot be joined through the query builder: it
    // quotes the call as a table name. Filter with EXISTS, the way the legs
    // clause below already does, and pick the overlapping ref in memory.
    const rows = (await this.drafts
      .createQueryBuilder('draft')
      .select("draft.hold_intent->'passengerRefs'", 'refs')
      .where('draft.user_id = :userId', { userId: input.userId })
      .andWhere('draft.idempotency_key <> :key', { key: input.idempotencyKey })
      .andWhere('draft.flow_state IN (:...states)', { states: LIVE_STATES })
      .andWhere('(draft.expires_at IS NULL OR draft.expires_at > now())')
      .andWhere(
        `EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(draft.hold_intent->'passengerRefs') AS ref
            WHERE ref IN (:...passengerIds)
         )`,
        { passengerIds: input.passengerIds },
      )
      .andWhere(
        `EXISTS (
           SELECT 1 FROM jsonb_array_elements(draft.hold_intent->'legs') AS leg
            WHERE leg->>'tripId' IN (:...tripIds)
         )`,
        { tripIds: input.tripIds },
      )
      .limit(1)
      .getRawMany()) as { refs: string[] | null }[];

    const wanted = new Set(input.passengerIds);
    return rows[0]?.refs?.find((ref) => wanted.has(ref)) ?? null;
  }

  async markHoldReleased(id: string, forSaga = false): Promise<void> {
    await this.set(
      id,
      { holdReleased: true },
      forSaga
        ? "flow_state = 'refunding' AND settlement_outcome = 'no_seats' AND NOT charge_cancelled"
        : COMPENSATION_GUARD,
    );
  }

  async markChargeCancelled(id: string): Promise<void> {
    await this.set(id, { chargeCancelled: true }, COMPENSATION_GUARD);
  }

  async recordPaymentReference(id: string, reference: string): Promise<void> {
    await this.set(
      id,
      { paymentReference: reference },
      'payment_reference IS NULL',
    );
  }

  async completeCompensation(id: string): Promise<void> {
    await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        compensationStatus: 'complete',
        compensationNextAttemptAt: null,
        compensationLastError: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere(COMPENSATION_GUARD)
      .execute();
  }

  /** A charge that succeeded mid-compensation needs a human, not a retry. */
  async recordLatePayment(id: string, reason: string): Promise<void> {
    await this.set(
      id,
      {
        latePayment: true,
        compensationStatus: 'late_payment',
        compensationLastError: reason,
      },
      COMPENSATION_GUARD,
    );
  }

  async recordCompensationFailure(
    id: string,
    delayMs: number,
    error: string,
  ): Promise<void> {
    await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({
        compensationAttempts: () => 'compensation_attempts + 1',
        compensationNextAttemptAt: () =>
          `now() + (${Math.trunc(delayMs)} * interval '1 millisecond')`,
        compensationLastError: error,
        leaseUntil: null,
        leaseOwner: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere(COMPENSATION_GUARD)
      .execute();
  }

  /** Leases the steps a worker may resume, skipping another worker's rows. */
  async claimResumable(workerId: string): Promise<LeasedFlow[]> {
    const rawResult = await this.drafts.query(
      `WITH due AS (
         SELECT id FROM booking_draft
          WHERE parked_at IS NULL
            AND flow_state IN ('quote_pending', 'price_locked', 'hold_pending',
                               'payment_starting', 'confirming', 'refunding')
            AND resume_next_attempt_at <= now()
            AND (lease_until IS NULL OR lease_until < now())
          ORDER BY resume_next_attempt_at, created_at
          FOR UPDATE SKIP LOCKED
          LIMIT $2
       )
       UPDATE booking_draft draft
          SET lease_until = now() + interval '${LEASE_SECONDS} seconds',
              lease_owner = $1,
              resume_attempts = resume_attempts + 1
         FROM due WHERE draft.id = due.id
       RETURNING draft.id AS "id", draft.flow_state AS "flowState"`,
      [workerId, CLAIM_LIMIT],
    );
    return unwrapQueryResult<LeasedFlow>(rawResult);
  }

  async claimCompensable(workerId: string): Promise<string[]> {
    const rawResult = await this.drafts.query(
      `WITH due AS (
         SELECT id FROM booking_draft
           WHERE parked_at IS NULL
             AND compensation_status = 'pending'
             AND payment_succeeded_at IS NULL
            AND compensation_next_attempt_at <= now()
            AND (lease_until IS NULL OR lease_until < now())
          ORDER BY compensation_next_attempt_at
          FOR UPDATE SKIP LOCKED
          LIMIT $2
       )
       UPDATE booking_draft draft
          SET lease_until = now() + interval '${LEASE_SECONDS} seconds',
              lease_owner = $1
         FROM due WHERE draft.id = due.id
       RETURNING draft.id AS "id"`,
      [workerId, CLAIM_LIMIT],
    );
    return unwrapQueryResult<{ id: string }>(rawResult)
      .map((row) => row.id)
      .filter(Boolean);
  }

  async releaseLease(id: string, workerId: string): Promise<void> {
    await this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({ leaseUntil: null, leaseOwner: null })
      .where('id = :id', { id })
      .andWhere('lease_owner = :workerId', { workerId })
      .execute();
  }

  /** Hands a failed step back to the worker, a few seconds later. */
  async deferResume(
    id: string,
    workerId: string,
    error: string,
  ): Promise<number | null> {
    const result = await this.drafts.query(
      `UPDATE booking_draft
          SET resume_next_attempt_at = now() + interval '3 seconds',
              lease_until = NULL,
              lease_owner = NULL,
              compensation_last_error = $3,
              updated_at = now()
        WHERE id = $1 AND lease_owner = $2
        RETURNING resume_attempts AS attempts`,
      [id, workerId, error],
    );
    return unwrapQueryResult<{ attempts: number }>(result)[0]?.attempts ?? null;
  }

  async deferSaga(
    id: string,
    workerId: string,
    error: string,
  ): Promise<number | null> {
    const result = await this.drafts.query(
      `UPDATE booking_draft SET saga_attempts = saga_attempts + 1,
        resume_next_attempt_at = now() +
          LEAST(1000 * power(2, LEAST(saga_attempts + 1, 6)), 60000) * interval '1 millisecond',
        compensation_last_error = $3, lease_until = NULL, lease_owner = NULL,
        updated_at = now()
        WHERE id = $1 AND lease_owner = $2 AND flow_state IN ('confirming', 'refunding')
        RETURNING saga_attempts AS attempts`,
      [id, workerId, error],
    );
    return unwrapQueryResult<{ attempts: number }>(result)[0]?.attempts ?? null;
  }

  async deadLetterCompensation(
    id: string,
    attempts: number,
    error: string,
  ): Promise<void> {
    await this.drafts.query(
      `INSERT INTO booking_compensation_dead_letter
         (booking_reference, attempts, last_error)
       VALUES ($1, $2, $3)
       ON CONFLICT (booking_reference) DO UPDATE
         SET attempts = EXCLUDED.attempts,
             last_error = EXCLUDED.last_error,
             updated_at = now()`,
      [id, attempts, error],
    );
  }

  async withSweepAdvisoryLock<T>(
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const runner = this.drafts.manager.connection.createQueryRunner();
    await runner.connect();
    try {
      const lockRows = unwrapQueryResult<{ pg_try_advisory_lock: boolean }>(
        await runner.query('SELECT pg_try_advisory_lock($1)', [
          SAGA_SWEEP_LOCK_ID,
        ]),
      );
      if (!lockRows[0]?.pg_try_advisory_lock) {
        return { acquired: false };
      }
      try {
        return { acquired: true, value: await fn() };
      } finally {
        await runner
          .query('SELECT pg_advisory_unlock($1)', [SAGA_SWEEP_LOCK_ID])
          .catch(() => undefined);
      }
    } finally {
      await runner.release();
    }
  }

  async findOverdueActiveFlows(thresholds?: {
    prePaymentOverdueSeconds?: number;
    awaitingPaymentMarginSeconds?: number;
    confirmingOverdueSeconds?: number;
    refundingOverdueSeconds?: number;
    refundPendingOverdueSeconds?: number;
  }): Promise<OverdueBookingFlowRow[]> {
    const prePayment =
      thresholds?.prePaymentOverdueSeconds ?? SAGA_PRE_PAYMENT_OVERDUE_SECONDS;
    const awaitingMargin =
      thresholds?.awaitingPaymentMarginSeconds ??
      SAGA_AWAITING_PAYMENT_MARGIN_SECONDS;
    const confirming =
      thresholds?.confirmingOverdueSeconds ?? SAGA_CONFIRMING_OVERDUE_SECONDS;
    const refunding =
      thresholds?.refundingOverdueSeconds ?? SAGA_REFUNDING_OVERDUE_SECONDS;
    const refundPending =
      thresholds?.refundPendingOverdueSeconds ??
      SAGA_REFUND_PENDING_OVERDUE_SECONDS;

    const rawResult = await this.drafts.query(
      `SELECT id,
              flow_state AS "flowState",
              saga_step AS "sagaStep",
              compensation_status AS "compensationStatus",
              payment_succeeded_at AS "paymentSucceededAt",
              saga_attempts AS "sagaAttempts",
              resume_attempts AS "resumeAttempts",
              compensation_attempts AS "compensationAttempts",
              compensation_last_error AS "compensationLastError"
         FROM booking_draft
        WHERE parked_at IS NULL
          AND (lease_until IS NULL OR lease_until < now())
          AND (
            (flow_state IN ('quote_pending', 'price_locked', 'hold_pending', 'payment_starting')
              AND updated_at <= now() - ($1 || ' seconds')::interval)
            OR (flow_state = 'awaiting_payment'
              AND (
                (expires_at IS NOT NULL AND expires_at <= now() - ($2 || ' seconds')::interval)
                OR (expires_at IS NULL AND updated_at <= now() - ($1 || ' seconds')::interval)
              ))
            OR (flow_state = 'confirming'
              AND updated_at <= now() - ($3 || ' seconds')::interval)
            OR (flow_state = 'refunding'
              AND COALESCE(saga_step, 'refunding') = 'refunding'
              AND updated_at <= now() - ($4 || ' seconds')::interval)
            OR (flow_state = 'refunding'
              AND saga_step = 'refund_pending'
              AND updated_at <= now() - ($5 || ' seconds')::interval)
            OR (flow_state IN ('expired', 'abandoned', 'failed')
              AND payment_succeeded_at IS NULL
              AND compensation_status = 'pending'
              AND updated_at <= now() - ($1 || ' seconds')::interval)
          )
        ORDER BY updated_at ASC
        LIMIT 50`,
      [prePayment, awaitingMargin, confirming, refunding, refundPending],
    );
    return unwrapQueryResult<OverdueBookingFlowRow>(rawResult);
  }

  async parkBookingDraft(id: string, reason: string): Promise<boolean> {
    const rawResult = await this.drafts.query(
      `UPDATE booking_draft
          SET parked_at = now(),
              parked_reason = $2,
              lease_owner = NULL,
              lease_until = NULL,
              updated_at = now()
        WHERE id = $1
          AND parked_at IS NULL
       RETURNING id`,
      [id, reason],
    );
    return unwrapQueryResult<{ id: string }>(rawResult).length > 0;
  }

  async unparkBookingDraft(id: string): Promise<{
    id: string;
    flowState: BookingFlowState;
    sagaStep: string | null;
    parkedReason: string | null;
  } | null> {
    const rawResult = await this.drafts.query(
      `UPDATE booking_draft
          SET parked_at = NULL,
              parked_reason = NULL,
              saga_attempts = 0,
              resume_attempts = 0,
              compensation_attempts = 0,
              resume_next_attempt_at = CASE
                WHEN flow_state IN ('quote_pending', 'price_locked', 'hold_pending',
                                    'payment_starting', 'confirming', 'refunding')
                  THEN now()
                ELSE resume_next_attempt_at
              END,
              compensation_next_attempt_at = CASE
                WHEN compensation_status = 'pending' THEN now()
                ELSE compensation_next_attempt_at
              END,
              lease_owner = NULL,
              lease_until = NULL,
              updated_at = now()
        WHERE id = $1
          AND parked_at IS NOT NULL
       RETURNING id,
                 flow_state AS "flowState",
                 saga_step AS "sagaStep",
                 parked_reason AS "parkedReason"`,
      [id],
    );
    return (
      unwrapQueryResult<{
        id: string;
        flowState: BookingFlowState;
        sagaStep: string | null;
        parkedReason: string | null;
      }>(rawResult)[0] ?? null
    );
  }

  async listParkedBookingDrafts(limit = 100): Promise<ParkedSagaSummary[]> {
    const rawResult = await this.drafts.query(
      `SELECT 'booking_draft' AS "targetType",
              id AS "targetId",
              flow_state AS "flowState",
              COALESCE(saga_step, '') AS "sagaStep",
              GREATEST(saga_attempts, resume_attempts, compensation_attempts)::int AS attempts,
              to_char(parked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "parkedAt",
              COALESCE(parked_reason, '') AS "parkedReason",
              user_id AS "accountId"
         FROM booking_draft
        WHERE parked_at IS NOT NULL
        ORDER BY parked_at DESC
        LIMIT $1`,
      [limit],
    );
    return unwrapQueryResult<ParkedSagaSummary>(rawResult);
  }

  async recordSweepAudit(
    ctx: TransactionContext,
    entry: {
      id: string;
      sweepRunId: string;
      targetType: 'booking_draft' | 'trip_cancellation_run';
      targetId: string;
      flowStateBefore: string;
      sagaStepBefore: string | null;
      flowStateAfter: string;
      sagaStepAfter: string | null;
      action: 'resumed' | 'compensated' | 'parked' | 'unparked';
      reason: string;
      attempts: number;
      actorType: 'job' | 'operator';
      actorAccountId: string | null;
      correlationId: string;
      occurredAt: Date;
    },
  ): Promise<void> {
    await entityManagerOf(ctx).query(
      `INSERT INTO saga_sweep_audit (
         id, sweep_run_id, target_type, target_id,
         flow_state_before, saga_step_before, flow_state_after, saga_step_after,
         action, reason, attempts, actor_type, actor_account_id, correlation_id, occurred_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        entry.id,
        entry.sweepRunId,
        entry.targetType,
        entry.targetId,
        entry.flowStateBefore,
        entry.sagaStepBefore,
        entry.flowStateAfter,
        entry.sagaStepAfter,
        entry.action,
        entry.reason,
        entry.attempts,
        entry.actorType,
        entry.actorAccountId,
        entry.correlationId,
        entry.occurredAt,
      ],
    );
  }

  async listSweepAudit(filter: {
    fromIso?: string;
    toIso?: string;
    action?: string;
    actorType?: string;
    limit?: number;
  }): Promise<SagaSweepAuditEntry[]> {
    const rawResult = await this.drafts.query(
      `SELECT id,
              sweep_run_id AS "sweepRunId",
              target_type AS "targetType",
              target_id AS "targetId",
              flow_state_before AS "flowStateBefore",
              COALESCE(saga_step_before, '') AS "sagaStepBefore",
              flow_state_after AS "flowStateAfter",
              COALESCE(saga_step_after, '') AS "sagaStepAfter",
              action,
              reason,
              attempts::int AS attempts,
              actor_type AS "actorType",
              COALESCE(actor_account_id, '') AS "actorAccountId",
              correlation_id AS "correlationId",
              to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt"
         FROM saga_sweep_audit
        WHERE ($1::timestamptz IS NULL OR occurred_at >= $1)
          AND ($2::timestamptz IS NULL OR occurred_at <= $2)
          AND ($3::text IS NULL OR action = $3)
          AND ($4::text IS NULL OR actor_type = $4)
        ORDER BY occurred_at DESC, id DESC
        LIMIT $5`,
      [
        filter.fromIso || null,
        filter.toIso || null,
        filter.action || null,
        filter.actorType || null,
        filter.limit && filter.limit > 0 ? filter.limit : 100,
      ],
    );
    return unwrapQueryResult<SagaSweepAuditEntry>(rawResult);
  }

  async getReconciliationSnapshot(input: {
    fromIso?: string;
    toIso?: string;
    bookingReferences?: readonly string[];
  }): Promise<BookingReconciliationRecord[]> {
    const refs = [...(input.bookingReferences ?? [])].filter(Boolean);
    const from = input.fromIso || null;
    const to = input.toIso || null;
    const rawResult = await this.drafts.query(
      `SELECT d.id AS "bookingReference",
              d.user_id AS "accountId",
              d.flow_state AS "flowState",
              d.status AS "status",
              COALESCE(d.total_piastres, 0)::int AS "totalPiastres",
              'EGP' AS "currency",
              COALESCE(d.payment_reference::text, '') AS "paymentReference",
              COALESCE(to_char(d.payment_succeeded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), '') AS "paymentSucceededAt",
              COALESCE(d.saga_step, '') AS "sagaStep",
              COUNT(t.id)::int AS "ticketCount",
              COUNT(t.id) FILTER (WHERE t.status = 'active')::int AS "activeTicketCount",
              (d.parked_at IS NOT NULL) AS "parked",
              COALESCE(d.parked_reason, '') AS "parkedReason",
              to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
              to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
              d.charge_cancelled AS "chargeCancelled"
         FROM booking_draft d
         LEFT JOIN ticket t ON t.booking_reference = d.id
        WHERE (
          ($1::timestamptz IS NULL AND $2::timestamptz IS NULL AND cardinality($3::text[]) = 0)
          OR (
            ($1::timestamptz IS NOT NULL OR $2::timestamptz IS NOT NULL)
            AND ($1::timestamptz IS NULL OR d.updated_at >= $1 OR d.created_at >= $1)
            AND ($2::timestamptz IS NULL OR d.created_at <= $2)
          )
          OR (cardinality($3::text[]) > 0 AND d.id::text = ANY($3::text[]))
        )
        GROUP BY d.id
        ORDER BY d.updated_at DESC
        LIMIT 2000`,
      [from, to, refs],
    );
    return unwrapQueryResult<BookingReconciliationRecord>(rawResult);
  }

  private async set(
    id: string,
    values: Record<string, unknown>,
    guard?: string,
  ): Promise<void> {
    const query = this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({ ...values, updatedAt: () => 'now()' })
      .where('id = :id', { id });
    if (guard) query.andWhere(guard);
    await query.execute();
  }

  /** A guarded transition: it changed a row, or another request got there. */
  private async transition(
    id: string,
    from: readonly BookingFlowState[],
    values: Record<string, unknown>,
    extraCondition?: string,
  ): Promise<boolean> {
    let query = this.drafts
      .createQueryBuilder()
      .update(BookingDraftEntity)
      .set({ ...values, updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('flow_state IN (:...from)', { from });
    if (extraCondition) query = query.andWhere(extraCondition);

    const result = await query.execute();
    return (result.affected ?? 0) > 0;
  }
}

/** The one place SettlementOutcome's wire case meets the column's own case. */
function settlementOutcomeColumnOf(
  outcome: SettlementOutcome,
): 'sold' | 'reallocated' | 'no_seats' {
  switch (outcome) {
    case 'SOLD':
      return 'sold';
    case 'REALLOCATED':
      return 'reallocated';
    case 'NO_SEATS':
      return 'no_seats';
  }
}

function idsOf(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.map((row: { id: string }) => row.id).filter(Boolean)
    : [];
}

function unwrapQueryResult<T>(result: unknown): T[] {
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
