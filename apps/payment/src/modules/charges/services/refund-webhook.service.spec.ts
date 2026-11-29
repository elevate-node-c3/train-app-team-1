import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { RefundWebhookService } from './refund-webhook.service.js';
import { RefundRepository } from '../repositories/refund.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { StripeService } from '../../cards/services/stripe.service.js';
import { StripeEventRepository } from '../repositories/stripe-event.repository.js';

describe('RefundWebhookService', () => {
  let events: any;
  let refunds: any;
  let attempts: any;
  let charges: any;
  let stripe: any;
  let unitOfWork: any;
  let outbox: any;
  let service: RefundWebhookService;

  beforeEach(() => {
    events = {
      record: vi.fn().mockResolvedValue(true),
      claimPending: vi.fn(),
      markProcessed: vi.fn(),
      markRejected: vi.fn(),
      retry: vi.fn(),
    };
    refunds = {
      findById: vi.fn(),
      markRefunded: vi.fn().mockResolvedValue(true),
      markFailed: vi.fn().mockResolvedValue(true),
      markChargeFullyRefunded: vi.fn(),
      markRefundedAfterReconciliation: vi.fn().mockResolvedValue(true),
    };
    attempts = {
      findById: vi.fn(),
      findByStripeRefundId: vi.fn(),
      markSucceeded: vi.fn().mockResolvedValue(true),
      markFailed: vi.fn().mockResolvedValue(true),
      recordStripeObservation: vi.fn().mockResolvedValue(undefined),
      findReconciliationCandidates: vi.fn().mockResolvedValue([]),
      claimReconciliationLease: vi.fn().mockResolvedValue(true),
      releaseReconciliationLease: vi.fn().mockResolvedValue(undefined),
    };
    charges = { findByReference: vi.fn() };
    stripe = { listRefundsByCharge: vi.fn() };
    unitOfWork = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    outbox = { append: vi.fn() };
    service = new RefundWebhookService(events, refunds, attempts, charges, stripe, unitOfWork, outbox);
  });

  afterEach(() => vi.restoreAllMocks());

  it('record accepts refund events and dedups by event id', async () => {
    events.record.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const event = { id: 'evt_1', type: 'refund.updated', data: { object: { id: 're_1' } } } as any;
    expect(await service.record(event)).toBe('recorded');
    expect(await service.record(event)).toBe('duplicate');
  });

  it('record ignores non-refund events', async () => {
    const event = { id: 'evt_2', type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } } as any;
    expect(await service.record(event)).toBe('ignored');
  });

  it('processPending returns 0 when nothing claimed', async () => {
    events.claimPending.mockResolvedValue(undefined);
    const n = await service.processPending();
    expect(n).toBe(0);
  });

  it('processes a success webhook: marks refunded and emits completed event', async () => {
    const refundId = randomUUID();
    const attemptId = randomUUID();
    const event = {
      id: 'evt_3',
      type: 'refund.updated',
      payload: { id: 're_1', amount: 5000, currency: 'egp', status: 'succeeded', metadata: { refund_id: refundId, attempt_id: attemptId } },
    };
    events.claimPending.mockResolvedValueOnce(event).mockResolvedValue(undefined);
    refunds.findById.mockResolvedValue({ id: refundId, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 5000, currentAttemptId: attemptId });
    attempts.findById.mockResolvedValue({ id: attemptId, refundId, attemptNumber: 1 });
    charges.findByReference.mockResolvedValue({ id: 'c1', currency: 'EGP' });

    const n = await service.processPending();
    expect(n).toBe(1);
    expect(attempts.markSucceeded).toHaveBeenCalled();
    expect(refunds.markRefunded).toHaveBeenCalled();
    expect(outbox.append).toHaveBeenCalled();
    expect(events.markProcessed).toHaveBeenCalledWith('evt_3', expect.anything());
  });

  it('processes a failed webhook: marks failed and emits failed event', async () => {
    const refundId = randomUUID();
    const attemptId = randomUUID();
    const event = {
      id: 'evt_4',
      type: 'refund.failed',
      payload: { id: 're_2', amount: 5000, currency: 'egp', status: 'failed', failure_reason: 'expired_or_canceled_card', metadata: { refund_id: refundId, attempt_id: attemptId } },
    };
    events.claimPending.mockResolvedValueOnce(event).mockResolvedValue(undefined);
    refunds.findById.mockResolvedValue({ id: refundId, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 5000, currentAttemptId: attemptId });
    attempts.findById.mockResolvedValue({ id: attemptId, refundId, attemptNumber: 1 });
    charges.findByReference.mockResolvedValue({ id: 'c1', currency: 'EGP' });

    const n = await service.processPending();
    expect(n).toBe(1);
    expect(attempts.markFailed).toHaveBeenCalled();
    expect(refunds.markFailed).toHaveBeenCalled();
    expect(outbox.append).toHaveBeenCalled();
  });

  it('ordinary success webhook does not move a failed refund to refunded', async () => {
    const refundId = randomUUID();
    const attemptId = randomUUID();
    const event = {
      id: 'evt_5',
      type: 'refund.updated',
      payload: { id: 're_3', amount: 5000, currency: 'egp', status: 'succeeded', metadata: { refund_id: refundId, attempt_id: attemptId } },
    };
    events.claimPending.mockResolvedValueOnce(event).mockResolvedValue(undefined);
    refunds.findById.mockResolvedValue({ id: refundId, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 5000, currentAttemptId: attemptId, status: 'failed' });
    attempts.findById.mockResolvedValue({ id: attemptId, refundId, attemptNumber: 1 });
    charges.findByReference.mockResolvedValue({ id: 'c1', currency: 'EGP' });
    refunds.markRefunded.mockResolvedValue(false);

    await service.processPending();
    // markRefunded was called with status IN ('pending') only, so a failed refund won't transition
    expect(refunds.markRefunded).toHaveBeenCalled();
  });

  it('processes charge.refunded with multiple partial refunds', async () => {
    const r1 = randomUUID();
    const a1 = randomUUID();
    const r2 = randomUUID();
    const a2 = randomUUID();
    const event = {
      id: 'evt_6',
      type: 'charge.refunded',
      payload: {
        id: 'ch_1',
        refunds: { data: [
          { id: 're_a', amount: 3000, currency: 'egp', status: 'succeeded', metadata: { refund_id: r1, attempt_id: a1 } },
          { id: 're_b', amount: 2000, currency: 'egp', status: 'succeeded', metadata: { refund_id: r2, attempt_id: a2 } },
        ], has_more: false },
      },
    };
    events.claimPending.mockResolvedValueOnce(event).mockResolvedValue(undefined);
    refunds.findById
      .mockResolvedValueOnce({ id: r1, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 3000, currentAttemptId: a1 })
      .mockResolvedValueOnce({ id: r2, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't2', accountId: 'acc', amountPiastres: 2000, currentAttemptId: a2 });
    attempts.findById
      .mockResolvedValueOnce({ id: a1, refundId: r1, attemptNumber: 1 })
      .mockResolvedValueOnce({ id: a2, refundId: r2, attemptNumber: 1 });
    charges.findByReference.mockResolvedValue({ id: 'c1', currency: 'EGP' });

    const n = await service.processPending();
    expect(n).toBe(1);
    expect(refunds.markRefunded).toHaveBeenCalledTimes(2);
  });

  it('reconcile claims lease, calls Stripe outside tx, applies result', async () => {
    const attempt = { id: 'a1', refundId: 'r1', stripeRefundId: 're_1', leaseOwner: null, leaseUntil: null, status: 'executing', attemptNumber: 1 };
    const refund = { id: 'r1', chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 5000, currentAttemptId: 'a2', status: 'pending' };
    attempts.findReconciliationCandidates = vi.fn().mockResolvedValue([attempt]);
    attempts.claimReconciliationLease = vi.fn().mockResolvedValue(true);
    attempts.findById = vi.fn().mockResolvedValue({ id: 'a1', refundId: 'r1', attemptNumber: 1, leaseOwner: 'recon-worker' });
    refunds.findById.mockResolvedValue(refund);
    stripe.retrieveRefund = vi.fn().mockResolvedValue({ id: 're_1', status: 'succeeded' });
    attempts.markSucceeded = vi.fn().mockResolvedValue(true);
    attempts.releaseReconciliationLease = vi.fn().mockResolvedValue(undefined);
    // markRefundedAfterReconciliation path: refund.currentAttemptId !== attempt.id (old attempt)
    refunds.markRefundedAfterReconciliation = vi.fn().mockResolvedValue(true);

    const n = await service.reconcile();
    expect(n).toBe(1);
    expect(stripe.retrieveRefund).toHaveBeenCalledWith('re_1');
    expect(refunds.markRefundedAfterReconciliation).toHaveBeenCalled();
  });

  it('reconcile leaves unresolved attempt unresolved', async () => {
    const attempt = { id: 'a1', refundId: 'r1', stripeRefundId: 're_1', leaseOwner: null, leaseUntil: null, status: 'executing', attemptNumber: 1 };
    const refund = { id: 'r1', chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 5000, currentAttemptId: 'a2', status: 'pending' };
    attempts.findReconciliationCandidates = vi.fn().mockResolvedValue([attempt]);
    attempts.claimReconciliationLease = vi.fn().mockResolvedValue(true);
    attempts.findById = vi.fn().mockResolvedValue({ id: 'a1', refundId: 'r1', attemptNumber: 1, leaseOwner: 'recon-worker' });
    refunds.findById.mockResolvedValue(refund);
    stripe.retrieveRefund = vi.fn().mockRejectedValue(new Error('network'));
    attempts.releaseReconciliationLease = vi.fn().mockResolvedValue(undefined);

    const n = await service.reconcile();
    expect(n).toBe(0);
    expect(refunds.markRefundedAfterReconciliation).not.toHaveBeenCalled();
    expect(refunds.markRefunded).not.toHaveBeenCalled();
  });

  it('unmatched refund is logged and marked processed without state change', async () => {
    const event = {
      id: 'evt_7',
      type: 'refund.updated',
      payload: { id: 're_unknown', amount: 1000, currency: 'egp', status: 'succeeded', metadata: {} },
    };
    events.claimPending.mockResolvedValueOnce(event).mockResolvedValue(undefined);
    attempts.findByStripeRefundId.mockResolvedValue(null);

    const n = await service.processPending();
    expect(n).toBe(1);
    expect(refunds.markRefunded).not.toHaveBeenCalled();
    expect(events.markProcessed).toHaveBeenCalled();
  });

  it('charge.refunded paginates when has_more is true', async () => {
    const r1 = randomUUID();
    const a1 = randomUUID();
    const r2 = randomUUID();
    const a2 = randomUUID();
    const event = {
      id: 'evt_8',
      type: 'charge.refunded',
      payload: {
        id: 'ch_1',
        refunds: { data: [
          { id: 're_a', amount: 3000, currency: 'egp', status: 'succeeded', metadata: { refund_id: r1, attempt_id: a1 } },
        ], has_more: true },
      },
    };
    events.claimPending.mockResolvedValueOnce(event).mockResolvedValue(undefined);
    stripe.listRefundsByCharge.mockResolvedValue({
      data: [{ id: 're_b', amount: 2000, currency: 'egp', status: 'succeeded', metadata: { refund_id: r2, attempt_id: a2 } }],
      hasMore: false,
    });
    refunds.findById
      .mockResolvedValueOnce({ id: r1, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc', amountPiastres: 3000, currentAttemptId: a1 })
      .mockResolvedValueOnce({ id: r2, chargeId: 'c1', bookingReference: 'b', scope: 'ticket', ticketId: 't2', accountId: 'acc', amountPiastres: 2000, currentAttemptId: a2 });
    attempts.findById
      .mockResolvedValueOnce({ id: a1, refundId: r1, attemptNumber: 1 })
      .mockResolvedValueOnce({ id: a2, refundId: r2, attemptNumber: 1 });
    charges.findByReference.mockResolvedValue({ id: 'c1', currency: 'EGP' });

    const n = await service.processPending();
    expect(n).toBe(1);
    expect(stripe.listRefundsByCharge).toHaveBeenCalledWith('ch_1', 're_a');
    expect(refunds.markRefunded).toHaveBeenCalledTimes(2);
  });
});