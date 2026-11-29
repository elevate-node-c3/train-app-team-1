import { Injectable } from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import {
  ErrorCode,
  type RefundChargeRequest,
  type RefundChargeResponse,
  type TicketCancelledPayloadV1,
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
    const charge = await this.charges.findByReference(
      payload.paymentReference,
      payload.bookingReference,
    );
    if (!charge) return 'skipped';

    const requestKey = `ticket:${payload.ticketId}:refund`;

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

      // Re-check after lock.
      const existingAfter = await this.refunds.findByRequestKey(requestKey);
      if (existingAfter) return 'handled';

      const inserted = await this.refunds.tryInsert(ctx, {
        id: uuid(),
        chargeId: charge.id,
        bookingReference: payload.bookingReference,
        scope: 'ticket',
        ticketId: payload.ticketId,
        accountId: payload.accountId,
        amountPiastres: payload.refundPiastres,
        requestKey,
      });

      if (!inserted) {
        // Over-refund: durable failed refund + event.
        const failed = await this.refunds.insertFailed(ctx, {
          id: uuid(),
          chargeId: charge.id,
          bookingReference: payload.bookingReference,
          scope: 'ticket',
          ticketId: payload.ticketId,
          accountId: payload.accountId,
          amountPiastres: payload.refundPiastres,
          requestKey,
          failureCode: 'REFUND_LIMIT_EXCEEDED',
          failureMessage: 'This refund would exceed the amount charged',
          retryable: false,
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
              ticketId: payload.ticketId,
              bookingReference: payload.bookingReference,
              accountId: payload.accountId,
              amountPiastres: payload.refundPiastres,
              failureCode: 'REFUND_LIMIT_EXCEEDED',
              failureMessage: 'This refund would exceed the amount charged',
              retryable: false,
            },
          }),
        );
        return 'handled';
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
      return 'handled';
    });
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
}