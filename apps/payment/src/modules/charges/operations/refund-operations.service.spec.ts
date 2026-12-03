import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@app/contracts';
import { RefundOperationsService } from './refund-operations.service.js';

describe('RefundOperationsService', () => {
  let refunds: any;
  let attempts: any;
  let audits: any;
  let charges: any;
  let stripe: any;
  let unitOfWork: any;
  let cls: any;
  let service: RefundOperationsService;

  beforeEach(() => {
    refunds = {
      listFailed: vi.fn(),
      findById: vi.fn(),
      findByIdForUpdate: vi.fn(),
      markPendingForRetry: vi.fn().mockResolvedValue(true),
      chargeExposure: vi
        .fn()
        .mockResolvedValue({ amountPiastres: 1000, refundBlocked: false, exposure: 0 }),
    };
    attempts = {
      findById: vi.fn(),
      insertQueued: vi.fn(),
      claimReconciliationLease: vi.fn().mockResolvedValue(false),
      releaseReconciliationLease: vi.fn(),
      markSucceeded: vi.fn(),
      markFailed: vi.fn(),
    };
    audits = {
      findByRequestKey: vi.fn().mockResolvedValue(null),
      insertIfAbsent: vi.fn().mockResolvedValue(true),
    };
    charges = { findByReference: vi.fn() };
    stripe = { retrieveRefund: vi.fn() };
    unitOfWork = {
      withTransaction: vi.fn(async (fn: any) => fn({})),
    };
    cls = {
      get: vi.fn((key: string) => (key.includes('roles') ? ['operator'] : 'op-1')),
    };
    service = new RefundOperationsService(
      refunds,
      attempts,
      audits,
      charges,
      stripe,
      cls,
      unitOfWork,
    );
  });

  it('listFailed requires operator role', async () => {
    cls.get = vi.fn((key: string) =>
      key.includes('roles') ? ['traveller'] : 'u1',
    );

    await expect(service.listFailed(10)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
  });

  it('retry rejects a pending refund', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'pending',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });

    await expect(service.retry('r1', 'idem-1')).rejects.toMatchObject({
      code: ErrorCode.REFUND_NOT_RETRYABLE,
    });
    expect(attempts.insertQueued).not.toHaveBeenCalled();
    expect(audits.insertIfAbsent).not.toHaveBeenCalled();
  });

  it('retry rejects a refunded refund', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'refunded',
      retryable: false,
      currentAttemptId: 'a1',
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });

    await expect(service.retry('r1', 'idem-1')).rejects.toMatchObject({
      code: ErrorCode.REFUND_NOT_RETRYABLE,
    });
    expect(attempts.insertQueued).not.toHaveBeenCalled();
    expect(audits.insertIfAbsent).not.toHaveBeenCalled();
  });

  it('retry rejects a non-retryable failed refund', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: false,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });

    await expect(service.retry('r1', 'idem-1')).rejects.toMatchObject({
      code: ErrorCode.REFUND_NOT_RETRYABLE,
    });
    expect(attempts.insertQueued).not.toHaveBeenCalled();
    expect(audits.insertIfAbsent).not.toHaveBeenCalled();
  });

  it('retry creates exactly one queued attempt with the next key and audit fields', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: 'a0',
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });
    attempts.findById.mockResolvedValue({
      id: 'a0',
      attemptNumber: 1,
      status: 'failed',
      stripeRefundId: null,
    });
    refunds.findByIdForUpdate.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: 'a0',
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });
    attempts.insertQueued.mockImplementation(
      async (_ctx: any, input: any) => ({
        ...input,
        status: 'queued',
      }),
    );

    const result = await service.retry('r1', 'idem-1');

    expect(result).toEqual({
      refundId: 'r1',
      status: 'PENDING',
      attemptNumber: 2,
    });
    expect(attempts.insertQueued).toHaveBeenCalledTimes(1);
    expect(audits.insertIfAbsent).toHaveBeenCalledTimes(1);
    expect(refunds.markPendingForRetry).toHaveBeenCalledTimes(1);

    const attemptInput = attempts.insertQueued.mock.calls[0][1];
    expect(attemptInput).toMatchObject({
      refundId: 'r1',
      attemptNumber: 2,
      stripeIdempotencyKey: 'k:2',
    });

    expect(audits.insertIfAbsent.mock.calls[0][1]).toMatchObject({
      refundId: 'r1',
      fromAttemptId: 'a0',
      toAttemptId: attemptInput.id,
      operatorAccountId: 'op-1',
      requestKey: 'retry:r1:idem-1',
    });
    expect(refunds.markPendingForRetry).toHaveBeenCalledWith(
      {},
      'r1',
      attemptInput.id,
    );
  });

  it('retry is idempotent for the same key before state validation', async () => {
    audits.findByRequestKey.mockResolvedValue({ toAttemptId: 'a-existing' });
    attempts.findById.mockResolvedValue({
      id: 'a-existing',
      attemptNumber: 3,
    });

    const result = await service.retry('r1', 'idem-1');

    expect(result.attemptNumber).toBe(3);
    expect(refunds.findById).not.toHaveBeenCalled();
    expect(attempts.insertQueued).not.toHaveBeenCalled();
    expect(audits.insertIfAbsent).not.toHaveBeenCalled();
  });

  it('retry returns REFUND_NOT_FOUND for an unknown refund', async () => {
    refunds.findById.mockResolvedValue(null);

    await expect(service.retry('r1', 'idem-1')).rejects.toMatchObject({
      code: ErrorCode.REFUND_NOT_FOUND,
    });
  });

  it('retry never calls Stripe to create a refund synchronously', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });
    refunds.findByIdForUpdate.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });

    await service.retry('r1', 'idem-1');

    expect(stripe.retrieveRefund).not.toHaveBeenCalled();
    expect(stripe.createRefund).toBeUndefined();
  });

  it('rejects a different key after a successful retry and replays the original key', async () => {
    const refund: any = {
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: 'a0',
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    };
    const attemptRows = new Map<string, any>([
      [
        'a0',
        {
          id: 'a0',
          attemptNumber: 1,
          status: 'failed',
          stripeRefundId: null,
        },
      ],
    ]);
    const auditRows = new Map<string, any>();

    refunds.findById.mockImplementation(async () => ({ ...refund }));
    refunds.findByIdForUpdate.mockImplementation(async () => ({ ...refund }));
    refunds.markPendingForRetry.mockImplementation(
      async (_ctx: any, _id: string, newAttemptId: string) => {
        refund.status = 'pending';
        refund.currentAttemptId = newAttemptId;
        return true;
      },
    );
    attempts.findById.mockImplementation(
      async (id: string) => attemptRows.get(id) ?? null,
    );
    attempts.insertQueued.mockImplementation(
      async (_ctx: any, input: any) => {
        const attempt = {
          id: input.id,
          attemptNumber: input.attemptNumber,
          status: 'queued',
          stripeRefundId: null,
        };
        attemptRows.set(input.id, attempt);
        return attempt;
      },
    );
    audits.findByRequestKey.mockImplementation(
      async (key: string) => auditRows.get(key) ?? null,
    );
    audits.insertIfAbsent.mockImplementation(
      async (_ctx: any, input: any) => {
        if (auditRows.has(input.requestKey)) return false;
        auditRows.set(input.requestKey, input);
        return true;
      },
    );

    const first = await service.retry('r1', 'key-A');
    expect(first).toEqual({
      refundId: 'r1',
      status: 'PENDING',
      attemptNumber: 2,
    });
    expect(refund.status).toBe('pending');
    expect(attemptRows.size).toBe(2);
    expect(auditRows.size).toBe(1);

    await expect(service.retry('r1', 'key-B')).rejects.toMatchObject({
      code: ErrorCode.REFUND_NOT_RETRYABLE,
    });
    expect(attemptRows.size).toBe(2);
    expect(auditRows.size).toBe(1);

    const findByIdCallsBeforeReplay = refunds.findById.mock.calls.length;
    const replay = await service.retry('r1', 'key-A');
    expect(replay).toEqual({
      refundId: 'r1',
      status: 'PENDING',
      attemptNumber: 2,
    });
    expect(refunds.findById.mock.calls.length).toBe(findByIdCallsBeforeReplay);
    expect(attemptRows.size).toBe(2);
    expect(auditRows.size).toBe(1);
  });

  it('retry is rejected when the charge is refund-blocked', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });
    refunds.findByIdForUpdate.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 100,
      requestKey: 'k',
    });
    refunds.chargeExposure.mockResolvedValue({
      amountPiastres: 1000,
      refundBlocked: true,
      exposure: 0,
    });

    await expect(service.retry('r1', 'idem-blocked')).rejects.toMatchObject({
      code: ErrorCode.REFUND_LIMIT_EXCEEDED,
    });
    expect(attempts.insertQueued).not.toHaveBeenCalled();
    expect(audits.insertIfAbsent).not.toHaveBeenCalled();
    expect(refunds.markPendingForRetry).not.toHaveBeenCalled();
  });

  it('retry is rejected when remaining exposure cannot cover the refund', async () => {
    refunds.findById.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 500,
      requestKey: 'k',
    });
    refunds.findByIdForUpdate.mockResolvedValue({
      id: 'r1',
      status: 'failed',
      retryable: true,
      currentAttemptId: null,
      chargeId: 'c1',
      amountPiastres: 500,
      requestKey: 'k',
    });
    refunds.chargeExposure.mockResolvedValue({
      amountPiastres: 1000,
      refundBlocked: false,
      exposure: 900,
    });

    await expect(service.retry('r1', 'idem-insufficient')).rejects.toMatchObject(
      {
        code: ErrorCode.REFUND_LIMIT_EXCEEDED,
      },
    );
    expect(attempts.insertQueued).not.toHaveBeenCalled();
    expect(audits.insertIfAbsent).not.toHaveBeenCalled();
    expect(refunds.markPendingForRetry).not.toHaveBeenCalled();
  });
});
