import { Injectable, Logger } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { CALLER_ACCOUNT_ID_KEY, CALLER_ROLES_KEY } from '@app/common';
import { ErrorCode, type ListFailedRefundsResponse, type RetryRefundResponse } from '@app/contracts';
import { PaymentError } from '../payment-error.js';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { Inject } from '@nestjs/common';
import { RefundRepository } from '../repositories/refund.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { RefundRetryAuditRepository } from '../repositories/refund-retry-audit.repository.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { StripeService } from '../../cards/services/stripe.service.js';
import { v4 as uuid } from 'uuid';

@Injectable()
export class RefundOperationsService {
  private readonly logger = new Logger(RefundOperationsService.name);

  constructor(
    private readonly refunds: RefundRepository,
    private readonly attempts: RefundAttemptRepository,
    private readonly audits: RefundRetryAuditRepository,
    private readonly charges: PaymentChargeRepository,
    private readonly stripe: StripeService,
    private readonly cls: ClsService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
  ) {}

  private requireOperator(): string {
    const roles = (this.cls.get<string[]>(CALLER_ROLES_KEY) ?? []) as string[];
    if (!roles.includes('operator')) throw new PaymentError(ErrorCode.FORBIDDEN);
    const accountId = this.cls.get<string>(CALLER_ACCOUNT_ID_KEY);
    if (!accountId) throw new PaymentError(ErrorCode.UNAUTHORIZED);
    return accountId;
  }

  async listFailed(limit = 50): Promise<ListFailedRefundsResponse> {
    this.requireOperator();
    const rows = await this.refunds.listFailed(limit);
    return {
      refunds: rows.map((r) => ({
        refundId: r.id,
        bookingReference: r.bookingReference,
        ticketId: r.ticketId,
        scope: r.scope,
        amountPiastres: r.amountPiastres,
        failureCode: r.failureCode ?? '',
        failureMessage: r.failureMessage ?? '',
        retryable: r.retryable,
        attemptNumber: 0,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async retry(refundId: string, idempotencyKey: string): Promise<RetryRefundResponse> {
    const operatorAccountId = this.requireOperator();
    if (!idempotencyKey) throw new PaymentError(ErrorCode.VALIDATION_ERROR);

    const auditKey = `retry:${refundId}:${idempotencyKey}`;

    // Idempotency: check audit first (before state validation).
    const existingAudit = await this.audits.findByRequestKey(auditKey);
    if (existingAudit?.toAttemptId) {
      const attempt = await this.attempts.findById(existingAudit.toAttemptId);
      return { refundId, status: 'PENDING', attemptNumber: attempt?.attemptNumber ?? 0 };
    }

    // Load refund.
    const refund = await this.refunds.findById(refundId);
    if (!refund) throw new PaymentError(ErrorCode.REFUND_NOT_FOUND);
    if (refund.status !== 'failed' || !refund.retryable) {
      throw new PaymentError(ErrorCode.REFUND_NOT_RETRYABLE);
    }

    const currentAttempt = refund.currentAttemptId
      ? await this.attempts.findById(refund.currentAttemptId)
      : null;

    // If the previous attempt has a Stripe refund id, reconcile with Stripe
    // using two-phase (no locks during network call) before allowing retry.
    if (currentAttempt?.stripeRefundId) {
      // Phase A: claim reconciliation lease in short tx.
      const leased = await this.unitOfWork.withTransaction(async (ctx) => {
        return this.attempts.claimReconciliationLease(ctx, currentAttempt.id, 'retry-recon');
      });
      if (leased) {
        // Phase B: Stripe lookup outside tx.
        let stripeStatus: string | null = null;
        try {
          const r = await this.stripe.retrieveRefund(currentAttempt.stripeRefundId);
          stripeStatus = r.status;
        } catch {
          stripeStatus = null;
        }
        // Phase C: apply in new tx with lease verification.
        const reconResult = await this.unitOfWork.withTransaction(async (ctx) => {
          const att = await this.attempts.findById(currentAttempt.id);
          if (!att || att.leaseOwner !== 'retry-recon') return 'unknown';
          if (stripeStatus === 'succeeded') {
            await this.attempts.markSucceeded(ctx, currentAttempt.id, 'succeeded', null);
            const moved = await this.refunds.markRefundedAfterReconciliation(
              ctx,
              refund.id,
              currentAttempt.id,
              new Date().toISOString().slice(0, 10),
            );
            if (moved) {
              // mark refunded; no new attempt
            }
            return 'succeeded';
          }
          if (stripeStatus === 'failed' || stripeStatus === 'canceled') {
            await this.attempts.markFailed(ctx, currentAttempt.id, 'stripe_refund_failed', 'stripe refund failed', true, stripeStatus, null, 'retry-recon');
            return 'failed';
          }
          return 'unknown';
        });
        await this.unitOfWork.withTransaction(async (ctx) => {
          await this.attempts.releaseReconciliationLease(ctx, currentAttempt.id, 'retry-recon');
        });

        if (reconResult === 'succeeded') {
          // Do not create a new attempt; refund reconciled.
          return { refundId, status: 'PENDING', attemptNumber: currentAttempt.attemptNumber };
        }
        if (reconResult === 'unknown') {
          throw new PaymentError(ErrorCode.REFUND_NOT_RETRYABLE);
        }
        // 'failed' → fall through to create new attempt
      }
    }

    // Active attempt check.
    if (
      currentAttempt &&
      (currentAttempt.status === 'queued' ||
        currentAttempt.status === 'executing' ||
        currentAttempt.status === 'submitted')
    ) {
      throw new PaymentError(ErrorCode.REFUND_NOT_RETRYABLE);
    }

    return this.unitOfWork.withTransaction(async (ctx) => {
      // Re-check audit idempotency under lock.
      const existingUnderLock = await this.audits.findByRequestKey(auditKey);
      if (existingUnderLock?.toAttemptId) {
        const attempt = await this.attempts.findById(existingUnderLock.toAttemptId);
        return {
          refundId,
          status: 'PENDING',
          attemptNumber: attempt?.attemptNumber ?? 0,
        };
      }

      // Re-read refund under lock.
      const lockedRefund = await this.refunds.findByIdForUpdate(ctx, refundId);
      if (!lockedRefund || lockedRefund.status !== 'failed' || !lockedRefund.retryable) {
        throw new PaymentError(ErrorCode.REFUND_NOT_RETRYABLE);
      }

      // Charge lock + exposure check.
      const chargeInfo = await this.refunds.chargeExposure(ctx, lockedRefund.chargeId);
      if (chargeInfo.refundBlocked) {
        throw new PaymentError(ErrorCode.REFUND_LIMIT_EXCEEDED);
      }
      if (chargeInfo.exposure + lockedRefund.amountPiastres > chargeInfo.amountPiastres) {
        throw new PaymentError(ErrorCode.REFUND_LIMIT_EXCEEDED);
      }

      const newAttemptNumber = (currentAttempt?.attemptNumber ?? 0) + 1;
      const newAttemptId = uuid();
      await this.attempts.insertQueued(ctx, {
        id: newAttemptId,
        refundId: lockedRefund.id,
        attemptNumber: newAttemptNumber,
        stripeIdempotencyKey: `${lockedRefund.requestKey}:${newAttemptNumber}`,
      });

      const inserted = await this.audits.insertIfAbsent(ctx, {
        id: uuid(),
        refundId: lockedRefund.id,
        fromAttemptId: lockedRefund.currentAttemptId,
        toAttemptId: newAttemptId,
        operatorAccountId,
        requestKey: auditKey,
      });
      if (!inserted) {
        const existing = await this.audits.findByRequestKey(auditKey);
        const attempt = existing?.toAttemptId ? await this.attempts.findById(existing.toAttemptId) : null;
        return {
          refundId,
          status: 'PENDING',
          attemptNumber: attempt?.attemptNumber ?? newAttemptNumber,
        };
      }

      await this.refunds.markPendingForRetry(ctx, lockedRefund.id, newAttemptId);

      return {
        refundId,
        status: 'PENDING',
        attemptNumber: newAttemptNumber,
      };
    });
  }
}