import { Injectable } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import {
  ErrorCode,
  type GetRefundStatusRequest,
  type GetRefundStatusResponse,
  type RefundChargeRequest,
  type RefundChargeResponse,
  type RefundSource,
  type TicketCancelledPayloadV1,
  type TripCancellationBookingVoidedPayloadV1,
} from '@app/contracts';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { Inject } from '@nestjs/common';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { PaymentError } from '../payment-error.js';
import { RefundRepository } from '../repositories/refund.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { buildRefundFailed } from '../refund-events.factory.js';

@Injectable()
export class RefundService {
  constructor(
    private readonly refunds: RefundRepository,
    private readonly attempts: RefundAttemptRepository,
    private readonly charges: PaymentChargeRepository,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
  ) {}

  async intakeTicketRefund(
    payload: TicketCancelledPayloadV1,
    correlationId: string,
  ): Promise<'handled' | 'skipped'> {
    return this.intakeSingleTicketRefund(
      {
        paymentReference: payload.paymentReference,
        bookingReference: payload.bookingReference,
        ticketId: payload.ticketId,
        accountId: payload.accountId,
        amountPiastres: payload.refundPiastres,
        source: 'ticket_cancellation',
      },
      correlationId,
    );
  }

  async intakeTripCancellationBookingVoided(
    payload: TripCancellationBookingVoidedPayloadV1,
    correlationId: string,
  ): Promise<'handled' | 'skipped'> {
    if (payload.tickets.length === 0) return 'handled';

    const charge = payload.paymentReference
      ? await this.charges.findByReference(
          payload.paymentReference,
          payload.bookingReference,
        )
      : await this.charges.findByBookingOrKey(payload.bookingReference, '');
    if (!charge) return 'skipped';

    return this.unitOfWork.withTransaction(async (ctx) => {
      const locked = await this.charges.findByReference(
        charge.id,
        charge.bookingReference,
        ctx,
      );
      if (!locked) return 'skipped';

      for (const ticket of payload.tickets) {
        await this.intakeTicketUnderLockedCharge(
          ctx,
          locked.id,
          {
            bookingReference: payload.bookingReference,
            ticketId: ticket.ticketId,
            accountId: payload.accountId,
            amountPiastres: ticket.refundPiastres,
            source: 'trip_cancellation',
          },
          correlationId,
        );
      }
      return 'handled';
    });
  }

  private async intakeSingleTicketRefund(
    input: {
      paymentReference: string;
      bookingReference: string;
      ticketId: string;
      accountId: string;
      amountPiastres: number;
      source: RefundSource;
    },
    correlationId: string,
  ): Promise<'handled' | 'skipped'> {
    const charge = await this.charges.findByReference(
      input.paymentReference,
      input.bookingReference,
    );
    if (!charge) return 'skipped';

    const requestKey = `ticket:${input.ticketId}:refund`;

    return this.unitOfWork.withTransaction(async (ctx) => {
      const existing = await this.refunds.findByRequestKey(requestKey);
      if (existing) return 'handled';

      // Lock charge row (findByReference with ctx uses pessimistic_write).
      const locked = await this.charges.findByReference(
        charge.id,
        charge.bookingReference,
        ctx,
      );
      if (!locked) return 'skipped';

      await this.intakeTicketUnderLockedCharge(
        ctx,
        locked.id,
        input,
        correlationId,
      );
      return 'handled';
    });
  }

  private async intakeTicketUnderLockedCharge(
    ctx: Parameters<UnitOfWorkPort['withTransaction']>[0] extends (
      ctx: infer C,
    ) => unknown
      ? C
      : never,
    chargeId: string,
    input: {
      bookingReference: string;
      ticketId: string;
      accountId: string;
      amountPiastres: number;
      source: RefundSource;
    },
    correlationId: string,
  ): Promise<void> {
    const requestKey = `ticket:${input.ticketId}:refund`;
    const existingAfter = await this.refunds.findByRequestKey(requestKey);
    if (existingAfter) return;

    const inserted = await this.refunds.tryInsert(ctx, {
      id: uuid(),
      chargeId,
      bookingReference: input.bookingReference,
      scope: 'ticket',
      ticketId: input.ticketId,
      accountId: input.accountId,
      amountPiastres: input.amountPiastres,
      requestKey,
      source: input.source,
    });

    if (!inserted) {
      // Over-refund: durable failed refund + event.
      const failed = await this.refunds.insertFailed(ctx, {
        id: uuid(),
        chargeId,
        bookingReference: input.bookingReference,
        scope: 'ticket',
        ticketId: input.ticketId,
        accountId: input.accountId,
        amountPiastres: input.amountPiastres,
        requestKey,
        failureCode: 'REFUND_LIMIT_EXCEEDED',
        failureMessage: 'This refund would exceed the amount charged',
        retryable: false,
        source: input.source,
      });
      await this.outbox.append(
        ctx,
        buildRefundFailed({
          eventId: uuid(),
          correlationId,
          occurredAt: new Date(),
          payload: {
            refundId: failed.id,
            attemptId: null,
            attemptNumber: 0,
            scope: 'ticket',
            source: input.source,
            ticketId: input.ticketId,
            bookingReference: input.bookingReference,
            accountId: input.accountId,
            amountPiastres: input.amountPiastres,
            failureCode: 'REFUND_LIMIT_EXCEEDED',
            failureMessage: 'This refund would exceed the amount charged',
            retryable: false,
          },
        }),
      );
      return;
    }

    // Insert queued attempt.
    const attemptId = uuid();
    await this.attempts.insertQueued(ctx, {
      id: attemptId,
      refundId: inserted.id,
      attemptNumber: 1,
      stripeIdempotencyKey: `${requestKey}:1`,
    });
    await this.refunds.setCurrentAttempt(ctx, inserted.id, attemptId);
  }

  async refundCharge(request: RefundChargeRequest): Promise<RefundChargeResponse> {
    const charge = await this.charges.findByReference(
      request.paymentReference,
      request.bookingReference,
    );
    if (!charge) throw new PaymentError(ErrorCode.RESOURCE_NOT_FOUND);

    const requestKey = `booking:${request.bookingReference}:refund`;

    return this.unitOfWork.withTransaction(async (ctx) => {
      const existing = await this.refunds.findByRequestKey(requestKey);
      if (existing) {
        if (existing.status === 'refunded') {
          return {
            status: 'REFUNDED',
            refundId: existing.id,
            amountPiastres: existing.amountPiastres,
            failureCode: '',
            refundedAtCairoDate: existing.refundedAtCairoDate ?? '',
          };
        }
        if (existing.status === 'pending') {
          return {
            status: 'ALREADY_PENDING',
            refundId: existing.id,
            amountPiastres: existing.amountPiastres,
            failureCode: '',
            refundedAtCairoDate: '',
          };
        }
        return {
          status: 'NOT_REFUNDABLE',
          refundId: existing.id,
          amountPiastres: 0,
          failureCode: existing.failureCode ?? 'REFUND_NOT_RETRYABLE',
          refundedAtCairoDate: '',
        };
      }

      // Lock charge row.
      const locked = await this.charges.findByReference(
        charge.id,
        charge.bookingReference,
        ctx,
      );
      if (!locked) throw new PaymentError(ErrorCode.RESOURCE_NOT_FOUND);

      // Re-check after lock.
      const existingAfter = await this.refunds.findByRequestKey(requestKey);
      if (existingAfter) {
        if (existingAfter.status === 'refunded') {
          return {
            status: 'REFUNDED',
            refundId: existingAfter.id,
            amountPiastres: existingAfter.amountPiastres,
            failureCode: '',
            refundedAtCairoDate: existingAfter.refundedAtCairoDate ?? '',
          };
        }
        if (existingAfter.status === 'pending') {
          return {
            status: 'ALREADY_PENDING',
            refundId: existingAfter.id,
            amountPiastres: existingAfter.amountPiastres,
            failureCode: '',
            refundedAtCairoDate: '',
          };
        }
        return {
          status: 'NOT_REFUNDABLE',
          refundId: existingAfter.id,
          amountPiastres: 0,
          failureCode: existingAfter.failureCode ?? 'REFUND_NOT_RETRYABLE',
          refundedAtCairoDate: '',
        };
      }

      if (charge.status === 'refunded') {
        // Legacy already-refunded charge; no new logical refund row.
        return {
          status: 'REFUNDED',
          refundId: null,
          amountPiastres: charge.refundAmountPiastres ?? charge.amountPiastres,
          failureCode: '',
          refundedAtCairoDate: '',
        };
      }
      if (charge.status !== 'succeeded') {
        return {
          status: 'NOT_REFUNDABLE',
          refundId: null,
          amountPiastres: 0,
          failureCode: 'CHARGE_NOT_REFUNDABLE',
          refundedAtCairoDate: '',
        };
      }

      if (charge.refundBlocked) {
        return {
          status: 'NOT_REFUNDABLE',
          refundId: null,
          amountPiastres: 0,
          failureCode: 'REFUND_LIMIT_EXCEEDED',
          refundedAtCairoDate: '',
        };
      }

      // Sum guard.
      const tryResult = await this.refunds.tryInsert(ctx, {
        id: uuid(),
        chargeId: charge.id,
        bookingReference: request.bookingReference,
        scope: 'booking',
        ticketId: null,
        accountId: request.accountId,
        amountPiastres: request.amountPiastres,
        requestKey,
        source: 'booking_refund',
      });
      if (!tryResult) {
        const failed = await this.refunds.insertFailed(ctx, {
          id: uuid(),
          chargeId: charge.id,
          bookingReference: request.bookingReference,
          scope: 'booking',
          ticketId: null,
          accountId: request.accountId,
          amountPiastres: request.amountPiastres,
          requestKey,
          failureCode: 'REFUND_LIMIT_EXCEEDED',
          failureMessage: 'This refund would exceed the amount charged',
          retryable: false,
          source: 'booking_refund',
        });
        await this.outbox.append(
          ctx,
          buildRefundFailed({
            eventId: uuid(),
            correlationId: request.bookingReference,
            occurredAt: new Date(),
            payload: {
              refundId: failed.id,
              attemptId: null,
              attemptNumber: 0,
              scope: 'booking',
              source: 'booking_refund',
              ticketId: null,
              bookingReference: request.bookingReference,
              accountId: request.accountId,
              amountPiastres: request.amountPiastres,
              failureCode: 'REFUND_LIMIT_EXCEEDED',
              failureMessage: 'This refund would exceed the amount charged',
              retryable: false,
            },
          }),
        );
        return {
          status: 'NOT_REFUNDABLE',
          refundId: failed.id,
          amountPiastres: 0,
          failureCode: 'REFUND_LIMIT_EXCEEDED',
          refundedAtCairoDate: '',
        };
      }

      const attemptId = uuid();
      await this.attempts.insertQueued(ctx, {
        id: attemptId,
        refundId: tryResult.id,
        attemptNumber: 1,
        stripeIdempotencyKey: `${requestKey}:1`,
      });
      await this.refunds.setCurrentAttempt(ctx, tryResult.id, attemptId);
      return {
        status: 'PENDING',
        refundId: tryResult.id,
        amountPiastres: request.amountPiastres,
        failureCode: '',
        refundedAtCairoDate: '',
      };
    });
  }

  /** Reads consolidated refund status and latest attempt number for sagas. */
  async getRefundStatus(
    request: GetRefundStatusRequest,
  ): Promise<GetRefundStatusResponse> {
    const refund = await this.refunds.findStatusByLookup(request);
    if (!refund) {
      return {
        found: false,
        refundId: '',
        status: '',
        amountPiastres: 0,
        refundedAtCairoDate: '',
        failureCode: '',
        attemptNumber: 0,
      };
    }
    const attempt = refund.currentAttemptId
      ? await this.attempts.findById(refund.currentAttemptId)
      : null;
    return {
      found: true,
      refundId: refund.id,
      status: refund.status,
      amountPiastres: refund.amountPiastres,
      refundedAtCairoDate: refund.refundedAtCairoDate ?? '',
      failureCode: refund.failureCode ?? '',
      attemptNumber: attempt?.attemptNumber ?? 1,
    };
  }
}