import { Injectable, Logger } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import {
  StripeRefundRejectedError,
  StripeService,
} from '../../cards/services/stripe.service.js';
import { RefundRepository } from '../repositories/refund.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { buildRefundFailed } from '../refund-events.factory.js';
import { v4 as uuid } from 'uuid';

const SAFE_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class RefundExecutionWorker {
  private readonly logger = new Logger(RefundExecutionWorker.name);

  constructor(
    private readonly refunds: RefundRepository,
    private readonly attempts: RefundAttemptRepository,
    private readonly charges: PaymentChargeRepository,
    private readonly stripe: StripeService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
  ) {}

  async runOnce(limit = 20): Promise<number> {
    let processed = 0;
    for (let i = 0; i < limit; i++) {
      const claimed = await this.unitOfWork.withTransaction(async (ctx) => {
        return this.attempts.claimNext(ctx, 'refund-worker');
      });
      if (!claimed) break;
      processed++;

      const { attempt, refund, charge } = claimed;

      // First dispatch: atomically set dispatched_at if not already set.
      let isFirstDispatch = false;
      await this.unitOfWork.withTransaction(async (ctx) => {
        isFirstDispatch = await this.attempts.markDispatched(ctx, attempt.id);
      });

      const firstSubmitted = attempt.firstSubmittedAt
        ? new Date(attempt.firstSubmittedAt).getTime()
        : null;
      const withinWindow =
        firstSubmitted === null || Date.now() - firstSubmitted < SAFE_WINDOW_MS;

      // Decide whether to call Stripe.
      let stripeResult: { stripeRefundId: string; status: string } | null = null;
      let ambiguous = false;
      let definitiveFailure: { code: string; message: string; retryable: boolean } | null = null;

      if (isFirstDispatch) {
        // First dispatch or safe replay within window: call Stripe outside tx.
        if (charge.stripePaymentIntentId && withinWindow) {
          try {
            stripeResult = await this.stripe.createRefund({
              paymentIntentId: charge.stripePaymentIntentId,
              amountPiastres: refund.amountPiastres,
              idempotencyKey: attempt.stripeIdempotencyKey,
              metadata: {
                refund_id: refund.id,
                attempt_id: attempt.id,
                booking_reference: refund.bookingReference,
                scope: refund.scope,
                ticket_id: refund.ticketId,
              },
            });
          } catch (error: unknown) {
            if (error instanceof StripeRefundRejectedError) {
              definitiveFailure = {
                code: error.failureCode,
                message: error.failureMessage,
                retryable: error.retryable,
              };
            } else {
              ambiguous = true;
            }
          }
        } else {
          ambiguous = true;
        }
      } else if (withinWindow) {
        // Safe replay: same key, same params.
        if (charge.stripePaymentIntentId) {
          try {
            stripeResult = await this.stripe.createRefund({
              paymentIntentId: charge.stripePaymentIntentId,
              amountPiastres: refund.amountPiastres,
              idempotencyKey: attempt.stripeIdempotencyKey,
              metadata: {
                refund_id: refund.id,
                attempt_id: attempt.id,
                booking_reference: refund.bookingReference,
                scope: refund.scope,
                ticket_id: refund.ticketId,
              },
            });
          } catch (error: unknown) {
            if (error instanceof StripeRefundRejectedError) {
              definitiveFailure = {
                code: error.failureCode,
                message: error.failureMessage,
                retryable: error.retryable,
              };
            } else {
              ambiguous = true;
            }
          }
        } else {
          ambiguous = true;
        }
      } else {
        // After safe window: reconcile only, no create.
        ambiguous = true;
      }

      if (stripeResult) {
        await this.unitOfWork.withTransaction(async (ctx) => {
          await this.attempts.markSubmitted(
            ctx,
            attempt.id,
            stripeResult!.stripeRefundId,
            stripeResult!.status,
            null,
            'refund-worker',
          );
        });
      } else if (definitiveFailure) {
        // Stripe refused the request itself: no Refund object and no webhook
        // will ever arrive. Record the logical failure in the same transaction.
        await this.unitOfWork.withTransaction(async (ctx) => {
          await this.attempts.markFailed(
            ctx,
            attempt.id,
            definitiveFailure!.code,
            definitiveFailure!.message,
            definitiveFailure!.retryable,
            null,
            null,
            'refund-worker',
          );
          const moved = await this.refunds.markFailed(
            ctx,
            refund.id,
            attempt.id,
            definitiveFailure!.code,
            definitiveFailure!.message,
            definitiveFailure!.retryable,
            ['pending', 'refunded'],
          );
          if (moved) {
            await this.outbox.append(
              ctx,
              buildRefundFailed({
                eventId: uuid(),
                correlationId: attempt.id,
                occurredAt: new Date(),
                payload: {
                  refundId: refund.id,
                  attemptId: attempt.id,
                  attemptNumber: attempt.attemptNumber,
                  scope: refund.scope,
                  ticketId: refund.ticketId,
                  bookingReference: refund.bookingReference,
                  accountId: refund.accountId,
                  amountPiastres: refund.amountPiastres,
                  failureCode: definitiveFailure!.code,
                  failureMessage: definitiveFailure!.message,
                  retryable: definitiveFailure!.retryable,
                },
              }),
            );
          }
        });
      } else if (ambiguous) {
        await this.unitOfWork.withTransaction(async (ctx) => {
          await this.attempts.requeueAmbiguous(
            ctx,
            attempt.id,
            'ambiguous',
            'ambiguous stripe result',
            new Date(Date.now() + 5000),
            'refund-worker',
          );
        });
      }
    }
    return processed;
  }
}