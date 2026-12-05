import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Metadata as GrpcMetadata } from '@grpc/grpc-js';
import { ClsService } from 'nestjs-cls';
import { firstValueFrom, timeout } from 'rxjs';
import type Stripe from 'stripe';
import {
  cairoCivilDateOf,
  ErrorCode,
  RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE,
  RECONCILIATION_DISCREPANCY_FOUND_VERSION,
  RECONCILIATION_DISCREPANCY_REPAIRED_EVENT_TYPE,
  RECONCILIATION_DISCREPANCY_REPAIRED_VERSION,
  type BookingGrpcService,
  type BookingReconciliationRecord,
  type GetReconciliationReportRequest,
  type GetReconciliationReportResponse,
  type ReconciliationActorType,
  type ReconciliationDiscrepancyCategory,
  type ReconciliationDiscrepancyFoundEvent,
  type ReconciliationDiscrepancyRepairedEvent,
  type RunReconciliationResponse,
} from '@app/contracts';
import { CORRELATION_ID_HEADER, CORRELATION_ID_KEY } from '@app/common';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';

import {
  IDEMPOTENCY_KEY_TTL_MS,
  RECONCILE_DAILY_WINDOW_SECONDS,
  RECONCILE_GRACE_SECONDS,
  RECONCILE_RECENT_WINDOW_SECONDS,
} from '../../../config/reconciliation.settings.js';
import { StripeService } from '../../cards/services/stripe.service.js';
import { PaymentError } from '../payment-error.js';
import { buildRefundCompleted } from '../refund-events.factory.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { ReconciliationRepository } from '../repositories/reconciliation.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { RefundRepository } from '../repositories/refund.repository.js';

export const BOOKING_RECONCILIATION_CLIENT = Symbol(
  'BOOKING_RECONCILIATION_CLIENT',
);
export const RECONCILE_TUNING_OPTIONS = Symbol('RECONCILE_TUNING_OPTIONS');

/**
 * An operator or job waits on reconciliation, not a traveller, so it may ask
 * booking for a whole-booking snapshot far more patiently than a request would.
 */
export const RECONCILE_BOOKING_DEADLINE_MS = 15_000;

export interface ReconcileTuningOptions {
  lockRetryMs?: number;
  manualWaitTimeoutMs?: number;
  bookingGrpcDeadlineMs?: number;
}

@Injectable()
export class StripeReconciliationService {
  private readonly logger = new Logger(StripeReconciliationService.name);

  constructor(
    private readonly stripe: StripeService,
    @Inject(BOOKING_RECONCILIATION_CLIENT)
    private readonly bookingClient: BookingGrpcService,
    private readonly repo: ReconciliationRepository,
    private readonly charges: PaymentChargeRepository,
    private readonly refunds: RefundRepository,
    private readonly attempts: RefundAttemptRepository,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
    @Optional()
    @Inject(RECONCILE_TUNING_OPTIONS)
    private readonly options?: ReconcileTuningOptions,
    @Optional() private readonly cls?: ClsService,
  ) {}

  async runReconciliation(input: {
    window?: string;
    actorType?: ReconciliationActorType;
    actorAccountId?: string | null;
    correlationId?: string;
  }): Promise<RunReconciliationResponse | null> {
    const actorType: ReconciliationActorType = input.actorType ?? 'job';
    const actorAccountId = input.actorAccountId || null;
    const correlationId =
      input.correlationId ||
      this.cls?.get<string>(CORRELATION_ID_KEY) ||
      randomUUID();
    const windowType = input.window === 'daily' ? 'daily' : 'recent';

    if (actorType === 'job') {
      const res = await this.repo.withReconcileAdvisoryLock(() =>
        this.executeRun({
          windowType,
          actorType,
          actorAccountId,
          correlationId,
        }),
      );
      return res.acquired ? res.value : null;
    }

    const retryMs = this.options?.lockRetryMs ?? 50;
    const waitMs = this.options?.manualWaitTimeoutMs ?? 5_000;
    const deadline = Date.now() + waitMs;
    while (true) {
      const res = await this.repo.withReconcileAdvisoryLock(() =>
        this.executeRun({
          windowType,
          actorType,
          actorAccountId,
          correlationId,
        }),
      );
      if (res.acquired) return res.value;
      if (Date.now() >= deadline) {
        throw new PaymentError(ErrorCode.CONFLICT);
      }
      await sleep(retryMs);
    }
  }

  async getReport(
    filter: GetReconciliationReportRequest,
  ): Promise<GetReconciliationReportResponse> {
    return this.repo.getReport(filter);
  }

  private async executeRun(input: {
    windowType: 'recent' | 'daily';
    actorType: ReconciliationActorType;
    actorAccountId: string | null;
    correlationId: string;
  }): Promise<RunReconciliationResponse> {
    const windowSeconds =
      input.windowType === 'daily'
        ? RECONCILE_DAILY_WINDOW_SECONDS
        : RECONCILE_RECENT_WINDOW_SECONDS;
    const windowTo = new Date();
    const windowFrom = new Date(windowTo.getTime() - windowSeconds * 1000);
    const graceCutoff = new Date(
      windowTo.getTime() - RECONCILE_GRACE_SECONDS * 1000,
    );
    const runId = randomUUID();

    const runSummary = await this.repo.createRun({
      id: runId,
      windowType: input.windowType,
      windowFrom,
      windowTo,
      graceCutoff,
      actorType: input.actorType,
      actorAccountId: input.actorAccountId,
      correlationId: input.correlationId,
    });

    const deadlineMs =
      this.options?.bookingGrpcDeadlineMs ?? RECONCILE_BOOKING_DEADLINE_MS;

    // ------------------------------------------------------------------
    // PHASE 1: Fetch ALL Stripe & local & Booking truth before repairing!
    // ------------------------------------------------------------------
    let stripeIntents: Stripe.PaymentIntent[] = [];
    let stripeRefunds: Stripe.Refund[] = [];
    let bookingSnapshot: BookingReconciliationRecord[] = [];
    let localCharges: Awaited<
      ReturnType<PaymentChargeRepository['listForReconciliation']>
    > = [];
    let localRefunds: Awaited<
      ReturnType<RefundRepository['listForReconciliation']>
    > = [];
    let latestAttempts: Awaited<
      ReturnType<RefundAttemptRepository['findLatestByRefundIds']>
    > = [];
    const verifiedExtraIntents = new Map<string, Stripe.PaymentIntent>();

    try {
      const gte = Math.floor(windowFrom.getTime() / 1000);
      const lte = Math.floor(windowTo.getTime() / 1000);

      stripeIntents = await this.fetchAllPaymentIntents(gte, lte);
      stripeRefunds = await this.fetchAllRefunds(gte, lte);

      const stripeIntentBookingRefs = stripeIntents
        .map((pi) => bookingRefOfMetadata(pi.metadata))
        .filter((v): v is string => Boolean(v));

      const graceCutoffUnix = Math.floor(graceCutoff.getTime() / 1000);
      const preFilteredRefunds = stripeRefunds.filter(
        (r) => (r.created ?? 0) <= graceCutoffUnix,
      );

      localRefunds = await this.refunds.listForReconciliation({
        from: windowFrom,
        to: windowTo,
        refundIds: preFilteredRefunds
          .map((r) => r.metadata?.refund_id)
          .filter((v): v is string => Boolean(v)),
      });

      const localRefundBookingRefs = localRefunds.map((r) => r.bookingReference);
      const allBookingRefs = [
        ...new Set([...stripeIntentBookingRefs, ...localRefundBookingRefs]),
      ];

      localCharges = await this.charges.listForReconciliation({
        intentIds: stripeIntents.map((pi) => pi.id),
        bookingReferences: allBookingRefs,
      });

      const metadata = new GrpcMetadata();
      metadata.set(CORRELATION_ID_HEADER, input.correlationId);
      const snapshotRes = await firstValueFrom(
        this.bookingClient
          .getReconciliationSnapshot(
            {
              fromIso: windowFrom.toISOString(),
              toIso: windowTo.toISOString(),
              bookingReferences: allBookingRefs,
            },
            metadata,
            { deadline: Date.now() + deadlineMs },
          )
          .pipe(timeout(deadlineMs + 500)),
      );
      bookingSnapshot = snapshotRes.bookings ?? [];

      // Also fetch charges for any confirmed bookings whose local charge wasn't scanned yet
      const missingRefsForSnapshot = bookingSnapshot
        .map((b) => b.bookingReference)
        .filter((ref) => !localCharges.some((c) => c.bookingReference === ref));
      if (missingRefsForSnapshot.length > 0) {
        const extraCharges = await this.charges.listForReconciliation({
          intentIds: [],
          bookingReferences: missingRefsForSnapshot,
        });
        localCharges.push(...extraCharges);
      }

      // Retrieve any confirmed booking's Stripe intent that fell outside [windowFrom, windowTo]
      const scannedIntentIds = new Set(stripeIntents.map((pi) => pi.id));
      for (const charge of localCharges) {
        if (
          charge.stripePaymentIntentId &&
          !scannedIntentIds.has(charge.stripePaymentIntentId) &&
          !verifiedExtraIntents.has(charge.stripePaymentIntentId)
        ) {
          try {
            const retrieved = await this.stripe.retrievePaymentIntent(
              charge.stripePaymentIntentId,
            );
            verifiedExtraIntents.set(charge.stripePaymentIntentId, retrieved as unknown as Stripe.PaymentIntent);
          } catch (err: unknown) {
            // Only rethrow if transient/dependency failure; 404/resource_missing means missing at Stripe
            if (!isStripeMissingError(err)) throw err;
          }
        }
      }

      // Fetch any targeted Stripe refunds by PaymentIntent for pending refunds outside window
      const scannedStripeRefundIds = new Set(stripeRefunds.map((r) => r.id));
      const pendingChargesWithIntent = new Set<string>();
      for (const r of localRefunds) {
        if (r.status === 'pending') {
          const ch = localCharges.find((c) => c.id === r.chargeId);
          if (ch?.stripePaymentIntentId) {
            pendingChargesWithIntent.add(ch.stripePaymentIntentId);
          }
        }
      }
      for (const piId of pendingChargesWithIntent) {
        const targeted = await this.fetchRefundsByPaymentIntent(piId);
        for (const r of targeted) {
          if (!scannedStripeRefundIds.has(r.id)) {
            stripeRefunds.push(r);
            scannedStripeRefundIds.add(r.id);
          }
        }
      }

      latestAttempts = await this.attempts.findLatestByRefundIds(
        localRefunds.map((r) => r.id),
      );
    } catch (error: unknown) {
      const reason = errorMessageOf(error);
      this.logger.error(
        `Reconciliation run ${runId} aborted during data collection: ${reason}`,
      );
      await this.repo.abortRun(runId, reason, {
        stripeIntentsScanned: stripeIntents.length,
        stripeRefundsScanned: stripeRefunds.length,
      });
      return {
        run: {
          ...runSummary,
          status: 'aborted',
          failureReason: reason,
          stripeIntentsScanned: stripeIntents.length,
          stripeRefundsScanned: stripeRefunds.length,
          finishedAt: new Date().toISOString(),
        },
      };
    }

    // ------------------------------------------------------------------
    // PHASE 2: Compare & repair verified discrepancies one by one.
    // ------------------------------------------------------------------
    const graceCutoffMs = graceCutoff.getTime();
    const graceCutoffUnix = Math.floor(graceCutoffMs / 1000);

    const maturedIntents = stripeIntents.filter(
      (pi) => pi.created <= graceCutoffUnix,
    );
    const maturedStripeRefunds = stripeRefunds.filter(
      (r) => (r.created ?? 0) <= graceCutoffUnix,
    );

    const bookingsByRef = new Map(
      bookingSnapshot.map((b) => [b.bookingReference, b]),
    );
    const chargesByPi = new Map<string, (typeof localCharges)[number]>();
    const chargesByBooking = new Map<string, (typeof localCharges)[number]>();
    for (const c of localCharges) {
      if (c.stripePaymentIntentId) chargesByPi.set(c.stripePaymentIntentId, c);
      chargesByBooking.set(c.bookingReference, c);
    }

    const latestAttemptByRefund = new Map<
      string,
      (typeof latestAttempts)[number]
    >();
    const attemptByStripeRefundId = new Map<
      string,
      (typeof latestAttempts)[number]
    >();
    for (const att of latestAttempts) {
      if (!latestAttemptByRefund.has(att.refundId)) {
        latestAttemptByRefund.set(att.refundId, att);
      }
      if (att.stripeRefundId) {
        attemptByStripeRefundId.set(att.stripeRefundId, att);
      }
    }
    const localRefundById = new Map(localRefunds.map((r) => [r.id, r]));

    let findingsCount = 0;
    let repairsCount = 0;

    try {
      // Rule A: Succeeded Stripe PaymentIntents -> check ENR booking/tickets & charge
      for (const pi of maturedIntents) {
        if (pi.status !== 'succeeded') continue;

        const bookingRef =
          bookingRefOfMetadata(pi.metadata) ??
          chargesByPi.get(pi.id)?.bookingReference ??
          null;
        const charge =
          chargesByPi.get(pi.id) ??
          (bookingRef ? chargesByBooking.get(bookingRef) : undefined);
        const booking = bookingRef ? bookingsByRef.get(bookingRef) : undefined;

        if (!booking && !charge) {
          const added = await this.recordFlagged({
            runId,
            discrepancyKey: `unmatched_stripe_charge:${pi.id}`,
            category: 'UNMATCHED_STRIPE_CHARGE',
            severity: 'critical',
            bookingReference: bookingRef,
            paymentReference: null,
            refundId: null,
            stripeObjectId: pi.id,
            reason: `Stripe charge ${pi.id} succeeded but no booking or local charge exists`,
            beforeState: {
              intentId: pi.id,
              amount: pi.amount,
              currency: pi.currency,
            },
            actorType: input.actorType,
            actorAccountId: input.actorAccountId,
            correlationId: input.correlationId,
          });
          if (added) findingsCount += 1;
          continue;
        }

        const expectedAmount = booking?.totalPiastres ?? charge?.amountPiastres;
        const expectedCurrency = (
          booking?.currency ??
          charge?.currency ??
          'EGP'
        ).toLowerCase();
        const receivedAmount = pi.amount_received ?? pi.amount;

        if (
          (typeof expectedAmount === 'number' &&
            (pi.amount !== expectedAmount || receivedAmount !== expectedAmount)) ||
          pi.currency?.toLowerCase() !== expectedCurrency
        ) {
          const added = await this.recordFlagged({
            runId,
            discrepancyKey: `charge_amount_mismatch:${pi.id}`,
            category: 'CHARGE_AMOUNT_MISMATCH',
            severity: 'critical',
            bookingReference: bookingRef,
            paymentReference: charge?.id ?? null,
            refundId: null,
            stripeObjectId: pi.id,
            reason: `Stripe amount/currency (${pi.amount}/${receivedAmount} ${pi.currency}) differs from ENR total (${expectedAmount} ${expectedCurrency})`,
            beforeState: {
              stripeAmount: pi.amount,
              stripeAmountReceived: receivedAmount,
              stripeCurrency: pi.currency,
              bookingTotalPiastres: expectedAmount,
              bookingCurrency: expectedCurrency,
            },
            actorType: input.actorType,
            actorAccountId: input.actorAccountId,
            correlationId: input.correlationId,
          });
          if (added) findingsCount += 1;
          continue;
        }

        if (
          booking &&
          booking.flowState !== 'confirmed' &&
          booking.flowState !== 'refunded' &&
          booking.activeTicketCount === 0
        ) {
          const discrepancyKey = `charged_without_tickets:${pi.id}`;
          const amountPiastres = expectedAmount ?? pi.amount;
          const ensuredCharge = await this.unitOfWork.withTransaction(
            async (ctx) =>
              this.charges.ensureSucceededFromReconciliation(
                {
                  bookingReference: booking.bookingReference,
                  stripePaymentIntentId: pi.id,
                  amountPiastres,
                  currency: 'EGP',
                },
                ctx,
              ),
          );

          const beforeState = {
            bookingFlowState: booking.flowState,
            activeTicketCount: booking.activeTicketCount,
            chargeStatus: charge?.status ?? null,
            stripeIntentId: pi.id,
          };

          const isNewFinding = await this.recordFound({
            runId,
            discrepancyKey,
            category: 'CHARGED_WITHOUT_TICKETS',
            severity: 'warning',
            bookingReference: booking.bookingReference,
            paymentReference: ensuredCharge.id,
            refundId: null,
            stripeObjectId: pi.id,
            reason: `Stripe charge ${pi.id} succeeded (${amountPiastres} piastres) but booking ${booking.bookingReference} was ${booking.flowState} with 0 tickets`,
            beforeState,
            actorType: input.actorType,
            actorAccountId: input.actorAccountId,
            correlationId: input.correlationId,
          });
          if (isNewFinding) findingsCount += 1;

          const metadata = new GrpcMetadata();
          metadata.set(CORRELATION_ID_HEADER, input.correlationId);
          const repaired = await firstValueFrom(
            this.bookingClient
              .reconcilePaidBooking(
                {
                  bookingReference: booking.bookingReference,
                  paymentEventId: `stripe_reconcile:${pi.id}`,
                  paymentReference: ensuredCharge.id,
                  amountPiastres,
                  currency: 'EGP',
                  correlationId: input.correlationId,
                },
                metadata,
                { deadline: Date.now() + deadlineMs },
              )
              .pipe(timeout(deadlineMs + 500)),
          );

          const isNewRepair = await this.recordRepaired({
            runId,
            discrepancyKey,
            category: 'CHARGED_WITHOUT_TICKETS',
            bookingReference: booking.bookingReference,
            paymentReference: ensuredCharge.id,
            refundId: repaired.refundId || null,
            stripeObjectId: pi.id,
            reason: `Completed paid booking under BR-36 (${repaired.outcome})`,
            beforeState,
            afterState: {
              outcome: repaired.outcome,
              flowStateAfter: repaired.flowStateAfter,
              ticketCount: repaired.ticketCount,
              refundId: repaired.refundId || null,
            },
            actorType: input.actorType,
            actorAccountId: input.actorAccountId,
            correlationId: input.correlationId,
          });
          if (isNewRepair) repairsCount += 1;
        }
      }

      // Rule B: Tickets without a successful Stripe charge -> FLAG ONLY, never auto-void!
      const succeededIntentByBooking = new Map<string, Stripe.PaymentIntent>();
      for (const pi of stripeIntents) {
        if (pi.status === 'succeeded') {
          const ref =
            bookingRefOfMetadata(pi.metadata) ??
            chargesByPi.get(pi.id)?.bookingReference;
          if (ref) succeededIntentByBooking.set(ref, pi);
        }
      }
      for (const pi of verifiedExtraIntents.values()) {
        if (pi.status === 'succeeded') {
          const ref =
            bookingRefOfMetadata(pi.metadata) ??
            chargesByPi.get(pi.id)?.bookingReference;
          if (ref) succeededIntentByBooking.set(ref, pi);
        }
      }

      for (const booking of bookingSnapshot) {
        if (booking.activeTicketCount <= 0 && booking.flowState !== 'confirmed') {
          continue;
        }
        const createdMs = Date.parse(booking.createdAt);
        if (Number.isFinite(createdMs) && createdMs > graceCutoffMs) {
          continue;
        }
        const matchingSucceededPi = succeededIntentByBooking.get(
          booking.bookingReference,
        );
        if (!matchingSucceededPi) {
          const ch = chargesByBooking.get(booking.bookingReference);
          const added = await this.recordFlagged({
            runId,
            discrepancyKey: `tickets_without_charge:${booking.bookingReference}`,
            category: 'TICKETS_WITHOUT_CHARGE',
            severity: 'critical',
            bookingReference: booking.bookingReference,
            paymentReference: ch?.id ?? booking.paymentReference ?? null,
            refundId: null,
            stripeObjectId: ch?.stripePaymentIntentId ?? null,
            reason: `CRITICAL ALERT: booking ${booking.bookingReference} has ${booking.activeTicketCount} active ticket(s) (${booking.flowState}) without a succeeded Stripe charge`,
            beforeState: {
              flowState: booking.flowState,
              activeTicketCount: booking.activeTicketCount,
              chargeStatus: ch?.status ?? null,
              stripePaymentIntentId: ch?.stripePaymentIntentId ?? null,
            },
            actorType: input.actorType,
            actorAccountId: input.actorAccountId,
            correlationId: input.correlationId,
          });
          if (added) {
            findingsCount += 1;
            this.logger.error(
              `CRITICAL ALERT: Tickets exist without charge on booking ${booking.bookingReference}; manual review required (never auto-voided)`,
            );
          }
        }
      }

      // Build map of matured Stripe refunds matched by refund_id metadata or stripe_refund_id
      const stripeRefundByLocalRefundId = new Map<string, Stripe.Refund>();
      const matchedStripeRefundIds = new Set<string>();

      for (const sr of maturedStripeRefunds) {
        const metaRefundId = sr.metadata?.refund_id;
        if (metaRefundId && localRefundById.has(metaRefundId)) {
          stripeRefundByLocalRefundId.set(metaRefundId, sr);
          matchedStripeRefundIds.add(sr.id);
          continue;
        }
        const att = attemptByStripeRefundId.get(sr.id);
        if (att && localRefundById.has(att.refundId)) {
          stripeRefundByLocalRefundId.set(att.refundId, sr);
          matchedStripeRefundIds.add(sr.id);
        }
      }

      // Rule C: Pending ENR refunds -> lost webhook OR missing at Stripe
      for (const refund of localRefunds) {
        if (refund.status !== 'pending') continue;
        if (refund.createdAt && refund.createdAt.getTime() > graceCutoffMs) {
          continue;
        }

        const attempt =
          (refund.currentAttemptId
            ? latestAttempts.find((a) => a.id === refund.currentAttemptId)
            : undefined) ?? latestAttemptByRefund.get(refund.id);
        const stripeRefund = stripeRefundByLocalRefundId.get(refund.id);

        if (stripeRefund) {
          if (
            stripeRefund.amount !== refund.amountPiastres ||
            stripeRefund.currency?.toLowerCase() !== 'egp'
          ) {
            const added = await this.recordFlagged({
              runId,
              discrepancyKey: `refund_amount_mismatch:${refund.id}:${stripeRefund.id}`,
              category: 'REFUND_AMOUNT_MISMATCH',
              severity: 'critical',
              bookingReference: refund.bookingReference,
              paymentReference: refund.chargeId,
              refundId: refund.id,
              stripeObjectId: stripeRefund.id,
              reason: `Stripe refund ${stripeRefund.id} (${stripeRefund.amount} ${stripeRefund.currency}) differs from local refund ${refund.id} (${refund.amountPiastres} EGP)`,
              beforeState: {
                stripeAmount: stripeRefund.amount,
                localAmount: refund.amountPiastres,
              },
              actorType: input.actorType,
              actorAccountId: input.actorAccountId,
              correlationId: input.correlationId,
            });
            if (added) findingsCount += 1;
            continue;
          }

          if (stripeRefund.status === 'succeeded') {
            const discrepancyKey = `refund_webhook_lost:${refund.id}:${stripeRefund.id}`;
            const refundedAtCairoDate = stripeRefundCairoDate(stripeRefund);
            const beforeState = {
              status: refund.status,
              stripeRefundId: stripeRefund.id,
              stripeStatus: stripeRefund.status,
            };

            const addedFinding = await this.recordFound({
              runId,
              discrepancyKey,
              category: 'REFUND_WEBHOOK_LOST',
              severity: 'info',
              bookingReference: refund.bookingReference,
              paymentReference: refund.chargeId,
              refundId: refund.id,
              stripeObjectId: stripeRefund.id,
              reason: `Refund ${refund.id} was Pending locally while Stripe refund ${stripeRefund.id} already succeeded`,
              beforeState,
              actorType: input.actorType,
              actorAccountId: input.actorAccountId,
              correlationId: input.correlationId,
            });
            if (addedFinding) findingsCount += 1;

            await this.unitOfWork.withTransaction(async (ctx) => {
              const attemptId = attempt?.id ?? refund.currentAttemptId;
              if (attemptId) {
                await this.attempts.markSucceeded(
                  ctx,
                  attemptId,
                  stripeRefund.status ?? 'succeeded',
                  stripeRefund as unknown as Record<string, unknown>,
                );
              }
              const moved = await this.refunds.markRefunded(
                ctx,
                refund.id,
                attemptId ?? '',
                refundedAtCairoDate,
              );
              if (moved) {
                await this.outbox.append(
                  ctx,
                  buildRefundCompleted({
                    eventId: randomUUID(),
                    correlationId: input.correlationId,
                    occurredAt: new Date(),
                    payload: {
                      refundId: refund.id,
                      attemptId: attemptId ?? '',
                      attemptNumber: attempt?.attemptNumber ?? 1,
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
                if (refund.scope === 'booking') {
                  await this.refunds.markChargeFullyRefunded(
                    ctx,
                    refund.chargeId,
                    refund.amountPiastres,
                  );
                }
              }
            });

            const addedRepair = await this.recordRepaired({
              runId,
              discrepancyKey,
              category: 'REFUND_WEBHOOK_LOST',
              bookingReference: refund.bookingReference,
              paymentReference: refund.chargeId,
              refundId: refund.id,
              stripeObjectId: stripeRefund.id,
              reason: `Recorded lost refund webhook as Refunded (${refundedAtCairoDate})`,
              beforeState,
              afterState: {
                status: 'refunded',
                refundedAtCairoDate,
              },
              actorType: input.actorType,
              actorAccountId: input.actorAccountId,
              correlationId: input.correlationId,
            });
            if (addedRepair) repairsCount += 1;
          }
          continue;
        }

        // Refund pending locally with NO record at Stripe
        const charge =
          localCharges.find((c) => c.id === refund.chargeId) ??
          chargesByBooking.get(refund.bookingReference);
        if (!charge?.stripePaymentIntentId || !attempt) continue;

        if (
          attempt.firstSubmittedAt &&
          Date.now() - attempt.firstSubmittedAt.getTime() >=
            IDEMPOTENCY_KEY_TTL_MS
        ) {
          const added = await this.recordFlagged({
            runId,
            discrepancyKey: `refund_idempotency_expired:${refund.id}:${attempt.id}`,
            category: 'REFUND_IDEMPOTENCY_EXPIRED',
            severity: 'critical',
            bookingReference: refund.bookingReference,
            paymentReference: refund.chargeId,
            refundId: refund.id,
            stripeObjectId: charge.stripePaymentIntentId,
            reason: `Refund ${refund.id} attempt ${attempt.id} idempotency key is >=24h old; manual verification required before refunding`,
            beforeState: {
              refundId: refund.id,
              attemptId: attempt.id,
              firstSubmittedAt: attempt.firstSubmittedAt.toISOString(),
            },
            actorType: input.actorType,
            actorAccountId: input.actorAccountId,
            correlationId: input.correlationId,
          });
          if (added) findingsCount += 1;
          continue;
        }

        const discrepancyKey = `refund_missing_at_stripe:${refund.id}:${attempt.id}`;
        const beforeState = {
          status: refund.status,
          idempotencyKey: attempt.stripeIdempotencyKey,
        };

        const addedFinding = await this.recordFound({
          runId,
          discrepancyKey,
          category: 'REFUND_MISSING_AT_STRIPE',
          severity: 'warning',
          bookingReference: refund.bookingReference,
          paymentReference: refund.chargeId,
          refundId: refund.id,
          stripeObjectId: charge.stripePaymentIntentId,
          reason: `Pending refund ${refund.id} had no refund record at Stripe; re-issuing with original idempotency key`,
          beforeState,
          actorType: input.actorType,
          actorAccountId: input.actorAccountId,
          correlationId: input.correlationId,
        });
        if (addedFinding) findingsCount += 1;

        const created = await this.stripe.createRefund({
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

        await this.unitOfWork.withTransaction(async (ctx) => {
          await this.attempts.markDispatched(ctx, attempt.id);
          await this.attempts.markSubmitted(
            ctx,
            attempt.id,
            created.stripeRefundId,
            created.status,
            created as unknown as Record<string, unknown>,
            'reconciliation',
          );
          if (created.status === 'succeeded') {
            const refundedAtCairoDate = cairoCivilDateOf(new Date());
            await this.attempts.markSucceeded(
              ctx,
              attempt.id,
              created.status,
              created as unknown as Record<string, unknown>,
            );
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
                  eventId: randomUUID(),
                  correlationId: input.correlationId,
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
              if (refund.scope === 'booking') {
                await this.refunds.markChargeFullyRefunded(
                  ctx,
                  refund.chargeId,
                  refund.amountPiastres,
                );
              }
            }
          }
        });

        const addedRepair = await this.recordRepaired({
          runId,
          discrepancyKey,
          category: 'REFUND_MISSING_AT_STRIPE',
          bookingReference: refund.bookingReference,
          paymentReference: refund.chargeId,
          refundId: refund.id,
          stripeObjectId: created.stripeRefundId,
          reason: `Submitted refund ${created.stripeRefundId} using idempotency key ${attempt.stripeIdempotencyKey}`,
          beforeState,
          afterState: {
            stripeRefundId: created.stripeRefundId,
            stripeStatus: created.status,
          },
          actorType: input.actorType,
          actorAccountId: input.actorAccountId,
          correlationId: input.correlationId,
        });
        if (addedRepair) repairsCount += 1;
      }

      // Rule D: Stripe refunds with no matching local refund -> FLAG ONLY (e.g. dashboard manual refund)
      for (const sr of maturedStripeRefunds) {
        if (matchedStripeRefundIds.has(sr.id)) continue;
        if (sr.status !== 'succeeded') continue;

        const piId =
          typeof sr.payment_intent === 'string'
            ? sr.payment_intent
            : sr.payment_intent?.id ?? null;
        const charge = piId ? chargesByPi.get(piId) : undefined;
        const added = await this.recordFlagged({
          runId,
          discrepancyKey: `unmatched_stripe_refund:${sr.id}`,
          category: 'UNMATCHED_STRIPE_REFUND',
          severity: 'critical',
          bookingReference: charge?.bookingReference ?? null,
          paymentReference: charge?.id ?? null,
          refundId: null,
          stripeObjectId: sr.id,
          reason: `Stripe refund ${sr.id} (${sr.amount} ${sr.currency}) has no matching ENR refund record`,
          beforeState: {
            stripeRefundId: sr.id,
            paymentIntentId: piId,
            amount: sr.amount,
            currency: sr.currency,
          },
          actorType: input.actorType,
          actorAccountId: input.actorAccountId,
          correlationId: input.correlationId,
        });
        if (added) findingsCount += 1;
      }
    } catch (error: unknown) {
      const reason = errorMessageOf(error);
      this.logger.error(
        `Reconciliation run ${runId} aborted mid-repair: ${reason}`,
      );
      await this.repo.abortRun(runId, reason, {
        stripeIntentsScanned: stripeIntents.length,
        stripeRefundsScanned: stripeRefunds.length,
        findingsCount,
        repairsCount,
      });
      return {
        run: {
          ...runSummary,
          status: 'aborted',
          failureReason: reason,
          stripeIntentsScanned: stripeIntents.length,
          stripeRefundsScanned: stripeRefunds.length,
          findingsCount,
          repairsCount,
          finishedAt: new Date().toISOString(),
        },
      };
    }

    await this.repo.completeRun(runId, {
      stripeIntentsScanned: stripeIntents.length,
      stripeRefundsScanned: stripeRefunds.length,
      findingsCount,
      repairsCount,
    });

    return {
      run: {
        ...runSummary,
        status: 'completed',
        stripeIntentsScanned: stripeIntents.length,
        stripeRefundsScanned: stripeRefunds.length,
        findingsCount,
        repairsCount,
        finishedAt: new Date().toISOString(),
      },
    };
  }

  private async fetchAllPaymentIntents(
    createdGte: number,
    createdLte: number,
  ): Promise<Stripe.PaymentIntent[]> {
    const out: Stripe.PaymentIntent[] = [];
    let startingAfter: string | undefined;
    while (true) {
      const page = await this.stripe.listPaymentIntentsWindow({
        createdGte,
        createdLte,
        startingAfter,
      });
      out.push(...page.data);
      if (!page.hasMore || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1]?.id;
    }
    return out;
  }

  private async fetchAllRefunds(
    createdGte: number,
    createdLte: number,
  ): Promise<Stripe.Refund[]> {
    const out: Stripe.Refund[] = [];
    let startingAfter: string | undefined;
    while (true) {
      const page = await this.stripe.listRefundsWindow({
        createdGte,
        createdLte,
        startingAfter,
      });
      out.push(...page.data);
      if (!page.hasMore || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1]?.id;
    }
    return out;
  }

  private async fetchRefundsByPaymentIntent(
    paymentIntentId: string,
  ): Promise<Stripe.Refund[]> {
    const out: Stripe.Refund[] = [];
    let startingAfter: string | undefined;
    while (true) {
      const page = await this.stripe.listRefundsByPaymentIntent(
        paymentIntentId,
        startingAfter,
      );
      out.push(...page.data);
      if (!page.hasMore || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1]?.id;
    }
    return out;
  }

  private async recordFound(input: {
    runId: string;
    discrepancyKey: string;
    category: ReconciliationDiscrepancyCategory;
    severity: 'info' | 'warning' | 'critical';
    bookingReference: string | null;
    paymentReference: string | null;
    refundId: string | null;
    stripeObjectId: string | null;
    reason: string;
    beforeState: Record<string, unknown>;
    actorType: ReconciliationActorType;
    actorAccountId: string | null;
    correlationId: string;
  }): Promise<boolean> {
    return this.unitOfWork.withTransaction(async (ctx) => {
      const { isNewAction } = await this.repo.recordFindingOrRepair(ctx, {
        ...input,
        action: 'found',
        afterState: null,
      });
      if (!isNewAction) return false;
      const event: ReconciliationDiscrepancyFoundEvent = {
        id: randomUUID(),
        type: RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE,
        version: RECONCILIATION_DISCREPANCY_FOUND_VERSION,
        producer: 'payment',
        occurredAt: new Date().toISOString(),
        correlationId: input.correlationId,
        payload: {
          runId: input.runId,
          discrepancyKey: input.discrepancyKey,
          category: input.category,
          severity: input.severity,
          bookingReference: input.bookingReference,
          paymentReference: input.paymentReference,
          refundId: input.refundId,
          stripeObjectId: input.stripeObjectId,
          reason: input.reason,
          beforeStateJson: JSON.stringify(input.beforeState),
          occurredAt: new Date().toISOString(),
        },
      };
      await this.outbox.append(ctx, event);
      return true;
    });
  }

  private async recordFlagged(input: {
    runId: string;
    discrepancyKey: string;
    category: ReconciliationDiscrepancyCategory;
    severity: 'info' | 'warning' | 'critical';
    bookingReference: string | null;
    paymentReference: string | null;
    refundId: string | null;
    stripeObjectId: string | null;
    reason: string;
    beforeState: Record<string, unknown>;
    actorType: ReconciliationActorType;
    actorAccountId: string | null;
    correlationId: string;
  }): Promise<boolean> {
    return this.unitOfWork.withTransaction(async (ctx) => {
      const { isNewAction } = await this.repo.recordFindingOrRepair(ctx, {
        ...input,
        action: 'flagged',
        afterState: null,
      });
      if (!isNewAction) return false;
      const event: ReconciliationDiscrepancyFoundEvent = {
        id: randomUUID(),
        type: RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE,
        version: RECONCILIATION_DISCREPANCY_FOUND_VERSION,
        producer: 'payment',
        occurredAt: new Date().toISOString(),
        correlationId: input.correlationId,
        payload: {
          runId: input.runId,
          discrepancyKey: input.discrepancyKey,
          category: input.category,
          severity: input.severity,
          bookingReference: input.bookingReference,
          paymentReference: input.paymentReference,
          refundId: input.refundId,
          stripeObjectId: input.stripeObjectId,
          reason: input.reason,
          beforeStateJson: JSON.stringify(input.beforeState),
          occurredAt: new Date().toISOString(),
        },
      };
      await this.outbox.append(ctx, event);
      return true;
    });
  }

  private async recordRepaired(input: {
    runId: string;
    discrepancyKey: string;
    category: ReconciliationDiscrepancyCategory;
    bookingReference: string | null;
    paymentReference: string | null;
    refundId: string | null;
    stripeObjectId: string | null;
    reason: string;
    beforeState: Record<string, unknown>;
    afterState: Record<string, unknown>;
    actorType: ReconciliationActorType;
    actorAccountId: string | null;
    correlationId: string;
  }): Promise<boolean> {
    return this.unitOfWork.withTransaction(async (ctx) => {
      const { isNewAction } = await this.repo.recordFindingOrRepair(ctx, {
        ...input,
        action: 'repaired',
      });
      if (!isNewAction) return false;
      const event: ReconciliationDiscrepancyRepairedEvent = {
        id: randomUUID(),
        type: RECONCILIATION_DISCREPANCY_REPAIRED_EVENT_TYPE,
        version: RECONCILIATION_DISCREPANCY_REPAIRED_VERSION,
        producer: 'payment',
        occurredAt: new Date().toISOString(),
        correlationId: input.correlationId,
        payload: {
          runId: input.runId,
          discrepancyKey: input.discrepancyKey,
          category: input.category,
          bookingReference: input.bookingReference,
          paymentReference: input.paymentReference,
          refundId: input.refundId,
          stripeObjectId: input.stripeObjectId,
          reason: input.reason,
          beforeStateJson: JSON.stringify(input.beforeState),
          afterStateJson: JSON.stringify(input.afterState),
          actorType: input.actorType,
          actorAccountId: input.actorAccountId,
          occurredAt: new Date().toISOString(),
        },
      };
      await this.outbox.append(ctx, event);
      return true;
    });
  }
}

function bookingRefOfMetadata(
  metadata?: Record<string, string> | null,
): string | null {
  return metadata?.bookingReference || metadata?.booking_reference || null;
}

function stripeRefundCairoDate(refundObj?: { created?: number } | null): string {
  const sec = refundObj?.created;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) {
    return cairoCivilDateOf(new Date(sec * 1000));
  }
  return cairoCivilDateOf(new Date());
}

function isStripeMissingError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  const statusCode = (error as { statusCode?: unknown })?.statusCode;
  return code === 'resource_missing' || statusCode === 404;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}
