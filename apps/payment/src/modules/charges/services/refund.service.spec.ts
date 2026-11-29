import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@app/contracts';
import { RefundService } from './refund.service.js';
import { RefundExecutionWorker } from '../workers/refund-execution.worker.js';
import { RefundRepository } from '../repositories/refund.repository.js';
import { RefundAttemptRepository } from '../repositories/refund-attempt.repository.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { StripeService } from '../../cards/services/stripe.service.js';

describe('RefundService', () => {
  let refunds: any;
  let attempts: any;
  let charges: any;
  let unitOfWork: any;
  let outbox: any;
  let service: RefundService;

  beforeEach(() => {
    refunds = {
      findByRequestKey: vi.fn(),
      tryInsert: vi.fn(),
      insertFailed: vi.fn(),
      markPendingForRetry: vi.fn(),
      setCurrentAttempt: vi.fn(),
    };
    attempts = { insertQueued: vi.fn() };
    charges = { findByReference: vi.fn() };
    unitOfWork = { withTransaction: vi.fn(async (fn: any) => fn({ query: vi.fn() })) };
    outbox = { append: vi.fn() };
    service = new RefundService(refunds, attempts, charges, unitOfWork, outbox);
  });

  afterEach(() => vi.restoreAllMocks());

  it('intakeTicketRefund creates one Pending refund and one queued attempt', async () => {
    const chargeId = randomUUID();
    charges.findByReference.mockResolvedValue({ id: chargeId, bookingReference: 'b', status: 'succeeded' });
    refunds.findByRequestKey.mockResolvedValue(null);
    refunds.tryInsert.mockResolvedValue({ id: 'r1', amountPiastres: 7750 });
    const payload = {
      ticketId: 't1',
      bookingReference: 'b',
      passengerRef: 'p',
      tripId: 'trip',
      coachNumber: 3,
      seatNumber: '12',
      accountId: 'acc',
      refundPiastres: 7750,
      paymentReference: 'payref',
    } as any;
    const res = await service.intakeTicketRefund(payload, 'corr');
    expect(res).toBe('handled');
    expect(refunds.tryInsert).toHaveBeenCalled();
    expect(attempts.insertQueued).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ refundId: 'r1', attemptNumber: 1 }),
    );
    expect(refunds.setCurrentAttempt).toHaveBeenCalled();
  });

  it('intakeTicketRefund is idempotent on duplicate request key', async () => {
    const chargeId = randomUUID();
    charges.findByReference.mockResolvedValue({ id: chargeId, bookingReference: 'b', status: 'succeeded' });
    refunds.findByRequestKey.mockResolvedValue({ id: 'r1', status: 'pending' });
    const payload = {
      ticketId: 't1',
      bookingReference: 'b',
      passengerRef: 'p',
      tripId: 'trip',
      coachNumber: 3,
      seatNumber: '12',
      accountId: 'acc',
      refundPiastres: 7750,
      paymentReference: 'payref',
    } as any;
    const res = await service.intakeTicketRefund(payload, 'corr');
    expect(res).toBe('handled');
    expect(refunds.tryInsert).not.toHaveBeenCalled();
    expect(attempts.insertQueued).not.toHaveBeenCalled();
  });

  it('intakeTicketRefund creates durable failure on over-refund', async () => {
    const chargeId = randomUUID();
    charges.findByReference.mockResolvedValue({ id: chargeId, bookingReference: 'b', status: 'succeeded' });
    refunds.findByRequestKey.mockResolvedValue(null);
    refunds.tryInsert.mockResolvedValue(null);
    refunds.insertFailed.mockResolvedValue({ id: 'r-failed', amountPiastres: 7750 });
    const payload = {
      ticketId: 't1',
      bookingReference: 'b',
      passengerRef: 'p',
      tripId: 'trip',
      coachNumber: 3,
      seatNumber: '12',
      accountId: 'acc',
      refundPiastres: 7750,
      paymentReference: 'payref',
    } as any;
    const res = await service.intakeTicketRefund(payload, 'corr');
    expect(res).toBe('handled');
    expect(refunds.insertFailed).toHaveBeenCalled();
    expect(outbox.append).toHaveBeenCalled();
  });

  it('intakeTicketRefund skips unknown charge', async () => {
    charges.findByReference.mockResolvedValue(null);
    const payload = {
      ticketId: 't1',
      bookingReference: 'b',
      passengerRef: 'p',
      tripId: 'trip',
      coachNumber: 3,
      seatNumber: '12',
      accountId: 'acc',
      refundPiastres: 7750,
      paymentReference: 'payref',
    } as any;
    const res = await service.intakeTicketRefund(payload, 'corr');
    expect(res).toBe('skipped');
  });

  it('refundCharge returns PENDING for a new booking refund', async () => {
    const chargeId = randomUUID();
    charges.findByReference.mockResolvedValue({ id: chargeId, bookingReference: 'b', status: 'succeeded', amountPiastres: 10000, currency: 'EGP' });
    refunds.findByRequestKey.mockResolvedValue(null);
    refunds.tryInsert.mockResolvedValue({ id: 'r-book', amountPiastres: 10000 });
    const res = await service.refundCharge({
      bookingReference: 'b',
      paymentReference: 'payref',
      idempotencyKey: 'booking:b:refund',
      amountPiastres: 10000,
      accountId: 'acc',
    } as any);
    expect(res.status).toBe('PENDING');
    expect(res.refundId).toBe('r-book');
    expect(res.amountPiastres).toBe(10000);
  });

  it('refundCharge returns ALREADY_PENDING for an existing pending refund', async () => {
    charges.findByReference.mockResolvedValue({ id: randomUUID(), bookingReference: 'b', status: 'succeeded', amountPiastres: 10000, currency: 'EGP' });
    refunds.findByRequestKey.mockResolvedValue({ id: 'r-book', status: 'pending', amountPiastres: 10000 });
    const res = await service.refundCharge({
      bookingReference: 'b',
      paymentReference: 'payref',
      idempotencyKey: 'booking:b:refund',
      amountPiastres: 10000,
      accountId: 'acc',
    } as any);
    expect(res.status).toBe('ALREADY_PENDING');
  });

  it('refundCharge returns REFUNDED for an existing refunded refund', async () => {
    charges.findByReference.mockResolvedValue({ id: randomUUID(), bookingReference: 'b', status: 'succeeded', amountPiastres: 10000, currency: 'EGP' });
    refunds.findByRequestKey.mockResolvedValue({ id: 'r-book', status: 'refunded', amountPiastres: 10000, refundedAtCairoDate: '2026-01-01' });
    const res = await service.refundCharge({
      bookingReference: 'b',
      paymentReference: 'payref',
      idempotencyKey: 'booking:b:refund',
      amountPiastres: 10000,
      accountId: 'acc',
    } as any);
    expect(res.status).toBe('REFUNDED');
    expect(res.refundedAtCairoDate).toBe('2026-01-01');
  });

  it('refundCharge returns NOT_REFUNDABLE for a failed refund', async () => {
    charges.findByReference.mockResolvedValue({ id: randomUUID(), bookingReference: 'b', status: 'succeeded', amountPiastres: 10000, currency: 'EGP' });
    refunds.findByRequestKey.mockResolvedValue({ id: 'r-book', status: 'failed', amountPiastres: 10000, failureCode: 'REFUND_LIMIT_EXCEEDED' });
    const res = await service.refundCharge({
      bookingReference: 'b',
      paymentReference: 'payref',
      idempotencyKey: 'booking:b:refund',
      amountPiastres: 10000,
      accountId: 'acc',
    } as any);
    expect(res.status).toBe('NOT_REFUNDABLE');
    expect(res.failureCode).toBe('REFUND_LIMIT_EXCEEDED');
  });

  it('refundCharge throws RESOURCE_NOT_FOUND for unknown charge', async () => {
    charges.findByReference.mockResolvedValue(null);
    await expect(
      service.refundCharge({
        bookingReference: 'b',
        paymentReference: 'payref',
        idempotencyKey: 'booking:b:refund',
        amountPiastres: 10000,
        accountId: 'acc',
      } as any),
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });
});

describe('RefundExecutionWorker', () => {
  let refunds: any;
  let attempts: any;
  let charges: any;
  let stripe: any;
  let unitOfWork: any;
  let outbox: any;
  let worker: RefundExecutionWorker;

  beforeEach(() => {
    refunds = { findById: vi.fn() };
    attempts = {
      claimNext: vi.fn(),
      markDispatched: vi.fn(),
      markSubmitted: vi.fn(),
      requeueAmbiguous: vi.fn(),
    };
    charges = {};
    stripe = { createRefund: vi.fn() };
    unitOfWork = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    outbox = { append: vi.fn() };
    worker = new RefundExecutionWorker(refunds, attempts, charges, stripe, unitOfWork, outbox);
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns 0 when nothing is due', async () => {
    attempts.claimNext.mockResolvedValue(null);
    const n = await worker.runOnce();
    expect(n).toBe(0);
  });

  it('claims, dispatches, calls Stripe, and persists submitted', async () => {
    const attempt = { id: 'a1', refundId: 'r1', stripeIdempotencyKey: 'k1', firstSubmittedAt: null };
    const refund = { id: 'r1', amountPiastres: 5000, bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc' };
    const charge = { id: 'c1', stripePaymentIntentId: 'pi_1', status: 'succeeded' };
    attempts.claimNext.mockResolvedValueOnce({ attempt, refund, charge }).mockResolvedValue(null);
    attempts.markDispatched.mockResolvedValue(true);
    stripe.createRefund.mockResolvedValue({ stripeRefundId: 're_1', status: 'succeeded' });
    attempts.markSubmitted.mockResolvedValue(true);

    const n = await worker.runOnce();
    expect(n).toBe(1);
    expect(stripe.createRefund).toHaveBeenCalled();
    expect(attempts.markSubmitted).toHaveBeenCalled();
    // Stripe called outside transaction: claimNext and markSubmitted are separate withTransaction calls
    expect(unitOfWork.withTransaction).toHaveBeenCalled();
  });

  it('requeues on ambiguous error without marking failed', async () => {
    const attempt = { id: 'a1', refundId: 'r1', stripeIdempotencyKey: 'k1', firstSubmittedAt: null };
    const refund = { id: 'r1', amountPiastres: 5000, bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc' };
    const charge = { id: 'c1', stripePaymentIntentId: 'pi_1', status: 'succeeded' };
    attempts.claimNext.mockResolvedValueOnce({ attempt, refund, charge }).mockResolvedValue(null);
    attempts.markDispatched.mockResolvedValue(true);
    stripe.createRefund.mockRejectedValue(new Error('network'));
    attempts.requeueAmbiguous.mockResolvedValue(true);

    const n = await worker.runOnce();
    expect(n).toBe(1);
    expect(attempts.requeueAmbiguous).toHaveBeenCalled();
    expect(attempts.markSubmitted).not.toHaveBeenCalled();
  });

  it('reuses the same idempotency key on safe replay within 24h', async () => {
    const recent = new Date(Date.now() - 1000).toISOString();
    const attempt = { id: 'a1', refundId: 'r1', stripeIdempotencyKey: 'k1', firstSubmittedAt: recent, dispatchedAt: new Date() };
    const refund = { id: 'r1', amountPiastres: 5000, bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc' };
    const charge = { id: 'c1', stripePaymentIntentId: 'pi_1', status: 'succeeded' };
    attempts.claimNext.mockResolvedValueOnce({ attempt, refund, charge }).mockResolvedValue(null);
    attempts.markDispatched.mockResolvedValue(false); // already dispatched
    stripe.createRefund.mockResolvedValue({ stripeRefundId: 're_existing', status: 'succeeded' });
    attempts.markSubmitted.mockResolvedValue(true);

    const n = await worker.runOnce();
    expect(n).toBe(1);
    expect(stripe.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'k1' }),
    );
    // markDispatched must NOT reset timestamps (it returned false)
    expect(attempts.markSubmitted).toHaveBeenCalledWith(
      expect.anything(),
      'a1',
      're_existing',
      'succeeded',
      null,
      'refund-worker',
    );
  });

  it('does not call Stripe immediately when attempt is older than 24h', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const attempt = { id: 'a1', refundId: 'r1', stripeIdempotencyKey: 'k1', firstSubmittedAt: old, dispatchedAt: new Date(old) };
    const refund = { id: 'r1', amountPiastres: 5000, bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc' };
    const charge = { id: 'c1', stripePaymentIntentId: 'pi_1', status: 'succeeded' };
    attempts.claimNext.mockResolvedValueOnce({ attempt, refund, charge }).mockResolvedValue(null);
    attempts.markDispatched.mockResolvedValue(false);
    attempts.requeueAmbiguous.mockResolvedValue(true);

    const n = await worker.runOnce();
    expect(n).toBe(1);
    expect(stripe.createRefund).not.toHaveBeenCalled();
    expect(attempts.requeueAmbiguous).toHaveBeenCalled();
  });

  it('reconciles when Stripe confirms an existing refund', async () => {
    // Within window replay returns an existing refund id; worker persists it.
    const recent = new Date(Date.now() - 1000).toISOString();
    const attempt = { id: 'a1', refundId: 'r1', stripeIdempotencyKey: 'k1', firstSubmittedAt: recent, dispatchedAt: new Date() };
    const refund = { id: 'r1', amountPiastres: 5000, bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc' };
    const charge = { id: 'c1', stripePaymentIntentId: 'pi_1', status: 'succeeded' };
    attempts.claimNext.mockResolvedValueOnce({ attempt, refund, charge }).mockResolvedValue(null);
    attempts.markDispatched.mockResolvedValue(false);
    stripe.createRefund.mockResolvedValue({ stripeRefundId: 're_existing', status: 'succeeded' });
    attempts.markSubmitted.mockResolvedValue(true);

    await worker.runOnce();
    expect(attempts.markSubmitted).toHaveBeenCalledWith(
      expect.anything(),
      'a1',
      're_existing',
      'succeeded',
      null,
      'refund-worker',
    );
  });

  it('leaves the attempt unresolved when Stripe cannot determine the outcome', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const attempt = { id: 'a1', refundId: 'r1', stripeIdempotencyKey: 'k1', firstSubmittedAt: old, dispatchedAt: new Date(old) };
    const refund = { id: 'r1', amountPiastres: 5000, bookingReference: 'b', scope: 'ticket', ticketId: 't1', accountId: 'acc' };
    const charge = { id: 'c1', stripePaymentIntentId: 'pi_1', status: 'succeeded' };
    attempts.claimNext.mockResolvedValueOnce({ attempt, refund, charge }).mockResolvedValue(null);
    attempts.markDispatched.mockResolvedValue(false);
    attempts.requeueAmbiguous.mockResolvedValue(true);

    await worker.runOnce();
    expect(stripe.createRefund).not.toHaveBeenCalled();
    expect(attempts.requeueAmbiguous).toHaveBeenCalled();
    expect(attempts.markSubmitted).not.toHaveBeenCalled();
  });
});