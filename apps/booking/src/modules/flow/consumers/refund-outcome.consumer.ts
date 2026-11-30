import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  REFUND_FAILED_EVENT_TYPE,
  REFUND_FAILED_VERSION,
  type BookingRefundedReasonKey,
  type EventEnvelope,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
  EventSubscription,
} from '@app/messaging';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { BookingFlowRepository } from '../repositories/booking-flow.repository.js';
import { TicketsRepository } from '../../tickets/tickets.repository.js';
import { parseRefundCompletedEvent, parseRefundFailedEvent } from '../refund-outcome.parser.js';
import { buildBookingRefunded } from '../confirmation-events.factory.js';
import { TripDisruptionService } from '../services/trip-disruption.service.js';
import { randomUUID } from 'node:crypto';

export const REFUND_OUTCOME_QUEUES = {
  [REFUND_COMPLETED_EVENT_TYPE]: 'booking.payment.refund.completed',
  [REFUND_FAILED_EVENT_TYPE]: 'booking.payment.refund.failed',
} as const;

export function createRefundOutcomeSubscriptions(
  handler: EventHandlerPort,
): EventSubscription[] {
  return Object.entries(REFUND_OUTCOME_QUEUES).map(([eventType, queueName]) => ({
    eventType,
    queueName,
    version:
      eventType === REFUND_COMPLETED_EVENT_TYPE
        ? REFUND_COMPLETED_VERSION
        : REFUND_FAILED_VERSION,
    handler,
  }));
}

@Injectable()
export class RefundOutcomeConsumer implements EventHandlerPort {
  private readonly logger = new Logger(RefundOutcomeConsumer.name);

  constructor(
    private readonly flowRepository: BookingFlowRepository,
    private readonly ticketsRepository: TicketsRepository,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
    @Optional() private readonly tripDisruption?: TripDisruptionService,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    if (envelope.type === REFUND_COMPLETED_EVENT_TYPE) {
      const payload = parseRefundCompletedEvent(envelope);
      if (payload.scope === 'ticket') {
        if (!payload.ticketId) return { status: 'skipped', skipReason: 'missing_ticket' };
        const ticket = await this.ticketsRepository.findById(payload.ticketId);
        if (!ticket || ticket.bookingReference !== payload.bookingReference) {
          return { status: 'skipped', skipReason: 'unknown_ticket' };
        }
        if (
          ticket.refundAttemptNumber !== null &&
          ticket.refundAttemptNumber === payload.attemptNumber &&
          !payload.reconciled
        ) {
          // stale ordinary event for the same attempt: ignore
          return { status: 'handled' };
        }
        const changed = await this.ticketsRepository.markTicketRefundOutcome(
          payload.ticketId,
          payload.bookingReference,
          {
            status: 'refunded',
            refundedAtCairoDate: payload.refundedAtCairoDate,
            attemptNumber: payload.attemptNumber,
            reconciled: payload.reconciled,
          },
        );
        if (changed && ticket.tripCancellationId && this.tripDisruption) {
          await this.tripDisruption.onTicketRefundSettled(
            ticket.tripCancellationId,
            envelope.correlationId,
          );
        }
        return { status: 'handled' };
      }
      // booking scope
      const draft = await this.flowRepository.findById(payload.bookingReference);
      if (!draft) return { status: 'skipped', skipReason: 'unknown_booking' };
      if (
        draft.refundReference &&
        draft.refundReference !== payload.refundId &&
        !payload.reconciled
      ) {
        return { status: 'skipped', skipReason: 'refund_mismatch' };
      }
      const recorded = await this.unitOfWork.withTransaction(async (ctx) => {
        return this.flowRepository.recordRefundOutcome(ctx, payload.bookingReference, {
          status: 'refunded',
          refundId: payload.refundId,
          refundedAtCairoDate: payload.refundedAtCairoDate,
          reconciled: payload.reconciled,
        });
      });
      if (recorded) {
        await this.unitOfWork.withTransaction(async (ctx) => {
          await this.outbox.append(
            ctx,
            buildBookingRefunded({
              eventId: randomUUID(),
              correlationId: envelope.correlationId,
              occurredAt: new Date(),
              payload: {
                bookingReference: payload.bookingReference,
                accountId: payload.accountId,
                amountPiastres: payload.amountPiastres,
                reasonKey:
                  (draft.cancellationReasonKey as BookingRefundedReasonKey) ??
                  'REASON_NO_SEATS_AFTER_LATE_PAYMENT',
              },
            }),
          );
        });
      }
      return { status: 'handled' };
    }

    if (envelope.type === REFUND_FAILED_EVENT_TYPE) {
      const payload = parseRefundFailedEvent(envelope);
      if (payload.scope === 'ticket') {
        if (!payload.ticketId) return { status: 'skipped', skipReason: 'missing_ticket' };
        const ticket = await this.ticketsRepository.findById(payload.ticketId);
        if (!ticket || ticket.bookingReference !== payload.bookingReference) {
          return { status: 'skipped', skipReason: 'unknown_ticket' };
        }
        const changed = await this.ticketsRepository.markTicketRefundOutcome(
          payload.ticketId,
          payload.bookingReference,
          {
            status: 'failed',
            attemptNumber: payload.attemptNumber,
            failureCode: payload.failureCode,
          },
        );
        if (changed && ticket.tripCancellationId && this.tripDisruption) {
          await this.tripDisruption.onTicketRefundSettled(
            ticket.tripCancellationId,
            envelope.correlationId,
          );
        }
        return { status: 'handled' };
      }
      // booking scope: track failure in saga fields only; do not change cancellation outcome
      const draft = await this.flowRepository.findById(payload.bookingReference);
      if (!draft) return { status: 'skipped', skipReason: 'unknown_booking' };
      if (draft.refundReference && draft.refundReference !== payload.refundId) {
        return { status: 'skipped', skipReason: 'refund_mismatch' };
      }
      await this.unitOfWork.withTransaction(async (ctx) => {
        await this.flowRepository.recordRefundOutcome(ctx, payload.bookingReference, {
          status: 'failed',
          failureCode: payload.failureCode,
        });
      });
      return { status: 'handled' };
    }

    return { status: 'skipped', skipReason: 'unknown_type' };
  }
}