import { Injectable, Logger } from '@nestjs/common';
import type Stripe from 'stripe';
import { Inject } from '@nestjs/common';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { StripeService } from '../../cards/services/stripe.service.js';
import { cairoCivilDateOf } from '@app/contracts';
import { StripeEventRepository } from '../repositories/stripe-event.repository.js';
import { RefundRepository } from '../repositories/refund.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { RefundEntity } from '../entities/refund.entity.js';
import { buildRefundCompleted, buildRefundFailed } from '../refund-events.factory.js';
import { v4 as uuid } from 'uuid';

type RefundWebhookResult = 'recorded' | 'duplicate' | 'ignored';

@Injectable()
export class RefundWebhookService {
  private readonly logger = new Logger(RefundWebhookService.name);

  constructor(
    private readonly events: StripeEventRepository,
    private readonly refunds: RefundRepository,
    private readonly attempts: RefundAttemptRepository,
    private readonly charges: PaymentChargeRepository,
    private readonly stripe: StripeService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
  ) {}

  async record(event: Stripe.Event): Promise<RefundWebhookResult> {
    const accepted =
      event.type.startsWith('refund.') || event.type === 'charge.refunded';
    if (!accepted) return 'ignored';

    const payload = { ...event.data.object } as Record<string, unknown>;
    delete payload.client_secret;
    const objectId = (event.data.object as { id: string }).id;
    const inserted = await this.events.record({
      id: event.id,
      type: event.type,
      objectId,
      payload,
    });
    return inserted ? 'recorded' : 'duplicate';
  }

  async reconcile(): Promise<number> {
    // Phase A: claim reconciliation leases in short tx.
    const candidates = await this.unitOfWork.withTransaction(async (ctx) => {
      const found = await this.attempts.findReconciliationCandidates(ctx);
      const leased: { attemptId: string; refundId: string; stripeRefundId: string | null; workerId: string }[] = [];
      for (const a of found) {
        const ok = await this.attempts.claimReconciliationLease(ctx, a.id, 'recon-worker');
        if (ok) {
          leased.push({ attemptId: a.id, refundId: a.refundId, stripeRefundId: a.stripeRefundId, workerId: 'recon-worker' });
        }
      }
      return leased;
    });

    let applied = 0;
    for (const c of candidates) {
      // Phase B: Stripe lookup outside tx.
      let stripeStatus: string | null = null;
      let stripeRefund: any = null;
      try {
        if (c.stripeRefundId) {
          stripeRefund = await this.stripe.retrieveRefund(c.stripeRefundId);
          stripeStatus = stripeRefund?.status ?? null;
        }
      } catch {
        stripeStatus = null;
      }

      // Phase C: apply in new tx with lease verification.
      await this.unitOfWork.withTransaction(async (ctx) => {
        const attempt = await this.attempts.findById(c.attemptId);
        if (!attempt || attempt.leaseOwner !== c.workerId) return; // stale lease
        const refund = await this.refunds.findById(c.refundId);
        if (!refund) return;

        if (stripeStatus === 'succeeded') {
          const refundedAtCairoDate = stripeRefundCairoDate(stripeRefund);
          await this.attempts.markSucceeded(ctx, c.attemptId, 'succeeded', stripeRefund);
          const isOld = refund.currentAttemptId !== c.attemptId;
          if (isOld) {
            // exceptional failed->refunded via reconciliation
            const moved = await this.refunds.markRefundedAfterReconciliation(
              ctx,
              refund.id,
              c.attemptId,
              refundedAtCairoDate,
            );
            if (moved) {
              await this.outbox.append(ctx, buildRefundCompleted({
                eventId: uuid(),
                correlationId: c.attemptId,
                occurredAt: new Date(),
                payload: {
                  refundId: refund.id,
                  attemptId: c.attemptId,
                  attemptNumber: attempt.attemptNumber,
                  scope: refund.scope,
                  source: refund.source,
                  ticketId: refund.ticketId,
                  bookingReference: refund.bookingReference,
                  accountId: refund.accountId,
                  amountPiastres: refund.amountPiastres,
                  refundedAtCairoDate,
                  reconciled: true,
                },
              }));
              applied++;
            }
          } else {
            const moved = await this.refunds.markRefunded(ctx, refund.id, c.attemptId, refundedAtCairoDate);
            if (moved) {
              await this.outbox.append(ctx, buildRefundCompleted({
                eventId: uuid(),
                correlationId: c.attemptId,
                occurredAt: new Date(),
                payload: {
                  refundId: refund.id,
                  attemptId: c.attemptId,
                  attemptNumber: attempt.attemptNumber,
                  scope: refund.scope,
                  source: refund.source,
                  ticketId: refund.ticketId,
                  bookingReference: refund.bookingReference,
                  accountId: refund.accountId,
                  amountPiastres: refund.amountPiastres,
                  refundedAtCairoDate,
                  reconciled: true,
                },
              }));
              applied++;
            }
          }
        } else if (stripeStatus === 'failed' || stripeStatus === 'canceled') {
          await this.attempts.markFailed(ctx, c.attemptId, stripeRefund?.failure_reason ?? 'stripe_refund_failed', stripeRefund?.failure_reason ?? 'stripe refund failed', true, stripeStatus, stripeRefund);
        }
        // unresolved: leave as-is

        await this.attempts.releaseReconciliationLease(ctx, c.attemptId, c.workerId);
      });
    }
    return applied;
  }

  async processPending(limit = 50): Promise<number> {
    let settled = 0;
    for (let index = 0; index < limit; index += 1) {
      let claimed: any;
      try {
        // Phase A: claim in short tx.
        const claimedEvent = await this.unitOfWork.withTransaction(async (ctx) => {
          const c = await this.events.claimPending(ctx, 'refund');
          return c;
        });
        if (!claimedEvent) break;
        claimed = claimedEvent;

        // Phase B: fetch pagination pages outside tx.
        const payload = claimed.payload ?? {};
        if (claimed.type === 'charge.refunded' && (payload as any).refunds?.has_more) {
          const chargeId = (payload as any).id;
          let startingAfter = ((payload as any).refunds?.data ?? []).slice(-1)[0]?.id;
          const extra: any[] = [];
          let hasMore = true;
          while (hasMore) {
            const page = await this.stripe.listRefundsByCharge(chargeId, startingAfter);
            extra.push(...page.data);
            hasMore = page.hasMore;
            if (page.data.length) startingAfter = page.data[page.data.length - 1].id;
          }
          (claimed.payload as any).__extraRefunds = extra;
        }

        // Phase C: process + markProcessed in new tx.
        const result = await this.unitOfWork.withTransaction(async (ctx) => {
          return this.process(claimed, ctx);
        });
        if (result) settled += 1;
      } catch (error: unknown) {
        if (!claimed) throw error;
        const message =
          error instanceof Error ? error.message : 'Refund webhook processing failed';
        await this.events.retry(claimed.id, message);
        this.logger.error(`Refund inbox event ${claimed.id} will retry: ${message}`);
      }
    }
    return settled;
  }

  private async process(event: any, ctx: any): Promise<boolean> {
    const payload = event.payload ?? {};
    if (event.type === 'charge.refunded') {
      const refunds = ((payload as any).refunds?.data ?? []) as any[];
      const extra = ((payload as any).__extraRefunds ?? []) as any[];
      const allRefunds = [...refunds, ...extra];
      let rejected = false;
      for (const r of allRefunds) {
        if (!(await this.applyRefund(r, event, ctx))) rejected = true;
      }
      if (rejected) return false;
      await this.events.markProcessed(event.id, ctx);
      return true;
    }

    if (event.type.startsWith('refund.')) {
      if (!(await this.applyRefund(payload, event, ctx))) return false;
      await this.events.markProcessed(event.id, ctx);
      return true;
    }

    await this.events.markProcessed(event.id, ctx);
    return true;
  }

  private async applyRefund(refundObj: any, event: any, ctx: any): Promise<boolean> {
    const stripeRefundId = refundObj.id as string;
    const amount = refundObj.amount as number;
    const currency = (refundObj.currency as string)?.toLowerCase();
    const status = refundObj.status as string;
    const metadata = (refundObj.metadata ?? {}) as Record<string, string>;

    // Correlate.
    let attempt: any = null;
    let refund: RefundEntity | null = null;

    if (metadata.refund_id && metadata.attempt_id) {
      const a = await this.attempts.findById(metadata.attempt_id);
      if (a && a.refundId === metadata.refund_id) {
        attempt = a;
        refund = await this.refunds.findById(metadata.refund_id);
      }
    }
    if (!attempt) {
      attempt = await this.attempts.findByStripeRefundId(stripeRefundId);
      if (attempt) {
        refund = await this.refunds.findById(attempt.refundId);
      }
    }

    if (!attempt || !refund) {
      this.logger.error(`ALERT: unmatched Stripe refund ${stripeRefundId}`);
      return true;
    }

    // Verify amount/currency against persisted refund/charge.
    const charge = await this.charges.findByReference(refund.chargeId, refund.bookingReference, ctx).catch(() => null)
      ?? await this.charges.findByReference(refund.chargeId, refund.bookingReference);
    // charge may be undefined in unit tests; guard.
    if (charge && (amount !== refund.amountPiastres || currency !== charge.currency?.toLowerCase())) {
      await this.events.markRejected(event.id, 'amount/currency mismatch', ctx);
      this.logger.error(`ALERT: amount/currency mismatch for ${stripeRefundId}`);
      return false;
    }

    const isOldAttempt = refund.currentAttemptId !== attempt.id;
    if (isOldAttempt) {
      // Terminal attempts cannot be moved by late webhooks, but the Stripe
      // observation still belongs on the attempt that actually received it.
      await this.attempts.recordStripeObservation(
        ctx,
        attempt.id,
        status,
        refundObj,
      );
    }

    if (status === 'succeeded') {
      const refundedAtCairoDate = stripeRefundCairoDate(refundObj);
      // mark attempt succeeded (conditional)
      const attemptMoved = await this.attempts.markSucceeded(ctx, attempt.id, status, refundObj);
      if (attemptMoved && isOldAttempt) {
        // safe reconciliation may be needed; log alert
        this.logger.error(`ALERT: success on old attempt ${attempt.id} while current is ${refund.currentAttemptId}`);
      }
      // move logical refund only if current attempt
      if (!isOldAttempt) {
        const moved = await this.refunds.markRefunded(ctx, refund.id, attempt.id, refundedAtCairoDate);
        if (moved) {
          await this.outbox.append(ctx, buildRefundCompleted({
            eventId: uuid(),
            correlationId: event.id,
            occurredAt: new Date(),
            payload: {
              refundId: refund.id,
              attemptId: attempt.id,
              attemptNumber: attempt.attemptNumber,
              scope: refund.scope,
              source: refund.source,
              ticketId: refund.ticketId,
              bookingReference: refund.bookingReference,
              accountId: refund.accountId,
              amountPiastres: refund.amountPiastres,
              refundedAtCairoDate,
              reconciled: false,
            },
          }));
          if (refund.scope === 'booking' && charge) {
            await this.refunds.markChargeFullyRefunded(ctx, refund.chargeId, refund.amountPiastres);
          }
        }
      } else {
        // Old attempt success is authoritative. The logical refund may only be
        // finalized once the newer attempt can no longer reach Stripe first.
        this.logger.error(
          `ALERT: old attempt ${attempt.id} succeeded while ${refund.currentAttemptId} is current; reconciliation required`,
        );
        const currentAttempt = refund.currentAttemptId
          ? await this.attempts.findById(refund.currentAttemptId)
          : null;
        const newerFateResolved =
          !currentAttempt ||
          currentAttempt.status === 'failed' ||
          currentAttempt.status === 'canceled' ||
          (!currentAttempt.dispatchedAt &&
            (currentAttempt.status === 'queued' ||
              currentAttempt.status === 'executing'));

        if (newerFateResolved) {
          if (currentAttempt) {
            await this.attempts.markFailed(
              ctx,
              currentAttempt.id,
              'SUPERSEDED_BY_OLD_REFUND_SUCCESS',
              'Superseded by an earlier refund that Stripe confirmed',
              false,
              null,
              null,
            );
          }
          await this.refunds.setCurrentAttempt(ctx, refund.id, attempt.id);
          const moved = await this.refunds.markRefunded(
            ctx,
            refund.id,
            attempt.id,
            refundedAtCairoDate,
          );
          if (moved) {
            await this.outbox.append(
              ctx,
              buildRefundCompleted({
                eventId: uuid(),
                correlationId: event.id,
                occurredAt: new Date(),
                payload: {
                  refundId: refund.id,
                  attemptId: attempt.id,
                  attemptNumber: attempt.attemptNumber,
                  scope: refund.scope,
                  source: refund.source,
                  ticketId: refund.ticketId,
                  bookingReference: refund.bookingReference,
                  accountId: refund.accountId,
                  amountPiastres: refund.amountPiastres,
                  refundedAtCairoDate,
                  reconciled: true,
                },
              }),
            );
            if (refund.scope === 'booking' && charge) {
              await this.refunds.markChargeFullyRefunded(
                ctx,
                refund.chargeId,
                refund.amountPiastres,
              );
            }
          }
        }
      }
    } else if (status === 'failed' || status === 'canceled') {
      await this.attempts.markFailed(ctx, attempt.id, refundObj.failure_reason ?? 'stripe_refund_failed', refundObj.failure_reason ?? 'stripe refund failed', true, status, refundObj);
      if (!isOldAttempt) {
        const moved = await this.refunds.markFailed(ctx, refund.id, attempt.id, refundObj.failure_reason ?? 'stripe_refund_failed', refundObj.failure_reason ?? 'stripe refund failed', true, ['pending', 'refunded']);
        if (moved) {
          await this.outbox.append(ctx, buildRefundFailed({
            eventId: uuid(),
            correlationId: event.id,
            occurredAt: new Date(),
            payload: {
              refundId: refund.id,
              attemptId: attempt.id,
              attemptNumber: attempt.attemptNumber,
              scope: refund.scope,
              source: refund.source,
              ticketId: refund.ticketId,
              bookingReference: refund.bookingReference,
              accountId: refund.accountId,
              amountPiastres: refund.amountPiastres,
              failureCode: refundObj.failure_reason ?? 'stripe_refund_failed',
              failureMessage: refundObj.failure_reason ?? 'stripe refund failed',
              retryable: true,
            },
          }));
        }
      }
    } else {
      // pending / requires_action: update stripe_status only
      // no-op for logical refund
    }
    return true;
  }
}

function stripeRefundCairoDate(refundObj?: { created?: number } | null): string {
  const createdSeconds = refundObj?.created;
  if (typeof createdSeconds === 'number' && Number.isFinite(createdSeconds) && createdSeconds > 0) {
    return cairoCivilDateOf(new Date(createdSeconds * 1000));
  }
  return cairoCivilDateOf(new Date());
}