import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSource } from 'typeorm';
import { CALLER_ACCOUNT_ID_KEY, CALLER_ROLES_KEY } from '@app/common';
import { ErrorCode } from '@app/contracts';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';

import { RefundEntity } from '../../apps/payment/src/modules/charges/entities/refund.entity.js';
import { RefundAttemptEntity } from '../../apps/payment/src/modules/charges/entities/refund-attempt.entity.js';
import { RefundRetryAuditEntity } from '../../apps/payment/src/modules/charges/entities/refund-retry-audit.entity.js';
import { RefundRepository } from '../../apps/payment/src/modules/charges/repositories/refund.repository.js';
import { RefundAttemptRepository } from '../../apps/payment/src/modules/charges/repositories/refund-attempt.repository.js';
import { RefundRetryAuditRepository } from '../../apps/payment/src/modules/charges/repositories/refund-retry-audit.repository.js';
import { RefundOperationsService } from '../../apps/payment/src/modules/charges/operations/refund-operations.service.js';
import {
  closePaymentDataSource,
  paymentDataSource,
  truncatePayment,
} from './support/payment-database.js';

let ds: DataSource;
let unitOfWork: TypeOrmUnitOfWork;
let refunds: RefundRepository;
let attempts: RefundAttemptRepository;
let audits: RefundRetryAuditRepository;
let service: RefundOperationsService;
let stripe: { retrieveRefund: ReturnType<typeof vi.fn> };
const operatorAccountId = randomUUID();

const ACTIVE_ATTEMPT_STATUSES = ['queued', 'executing', 'submitted'];

function isActiveAttempt(row: { status: string }): boolean {
  return ACTIVE_ATTEMPT_STATUSES.includes(row.status);
}

async function seedCharge(amountPiastres: number): Promise<string> {
  const id = randomUUID();
  await ds.query(
    `INSERT INTO payment_charge
       (id, booking_reference, idempotency_key, amount_piastres, currency, status)
     VALUES ($1, $2, $3, $4, 'EGP', 'succeeded')`,
    [id, randomUUID(), `seed:${id}`, amountPiastres],
  );
  return id;
}

async function seedFailedRefund(options: {
  chargeId: string;
  amountPiastres: number;
  withAttempt?: boolean;
  retryable?: boolean;
}): Promise<{ refundId: string; attemptId: string | null }> {
  const refundId = randomUUID();
  const attemptId = options.withAttempt === false ? null : randomUUID();

  await unitOfWork.withTransaction(async (ctx) => {
    await refunds.insertFailed(ctx, {
      id: refundId,
      chargeId: options.chargeId,
      bookingReference: randomUUID(),
      scope: 'ticket',
      ticketId: randomUUID(),
      accountId: randomUUID(),
      amountPiastres: options.amountPiastres,
      requestKey: `ticket:${refundId}:refund`,
      failureCode: 'stripe_refund_failed',
      failureMessage: 'card declined',
      retryable: options.retryable ?? true,
    });

    if (attemptId) {
      await attempts.insertQueued(ctx, {
        id: attemptId,
        refundId,
        attemptNumber: 1,
        stripeIdempotencyKey: `ticket:${refundId}:refund:1`,
      });
      await attempts.markFailed(
        ctx,
        attemptId,
        'stripe_refund_failed',
        'card declined',
        true,
        'failed',
        null,
        'seed',
      );
      await refunds.setCurrentAttempt(ctx, refundId, attemptId);
    }
  });

  return { refundId, attemptId };
}

async function loadAttempts(refundId: string): Promise<any[]> {
  return ds.query(
    `SELECT id, status, attempt_number, stripe_idempotency_key
       FROM refund_attempt
      WHERE refund_id = $1
      ORDER BY attempt_number`,
    [refundId],
  );
}

async function loadAudits(refundId: string): Promise<any[]> {
  return ds.query(
    `SELECT refund_id, from_attempt_id, to_attempt_id, operator_account_id, request_key
       FROM refund_retry_audit
      WHERE refund_id = $1`,
    [refundId],
  );
}

beforeEach(async () => {
  ds = await paymentDataSource();
  await truncatePayment(ds);

  refunds = new RefundRepository(ds.getRepository(RefundEntity));
  attempts = new RefundAttemptRepository(ds.getRepository(RefundAttemptEntity));
  audits = new RefundRetryAuditRepository(ds.getRepository(RefundRetryAuditEntity));
  unitOfWork = new TypeOrmUnitOfWork(new DataSourceInitializer(ds));
  stripe = { retrieveRefund: vi.fn() };

  const cls = {
    get: (key: string) => {
      if (key === CALLER_ROLES_KEY) return ['operator'];
      if (key === CALLER_ACCOUNT_ID_KEY) return operatorAccountId;
      return undefined;
    },
  };

  service = new RefundOperationsService(
    refunds,
    attempts,
    audits,
    {} as any,
    stripe as any,
    cls as any,
    unitOfWork,
  );
});

afterAll(async () => {
  await closePaymentDataSource();
});

describe('RefundOperationsService retry (real PostgreSQL)', () => {
  it('creates one retry, rejects a different key, and replays the original key', async () => {
    const chargeId = await seedCharge(10_000);
    const { refundId, attemptId } = await seedFailedRefund({
      chargeId,
      amountPiastres: 1_000,
      withAttempt: true,
    });

    const first = await service.retry(refundId, 'key-A');
    expect(first).toEqual({
      refundId,
      status: 'PENDING',
      attemptNumber: 2,
    });

    let attemptRows = await loadAttempts(refundId);
    expect(attemptRows).toHaveLength(2);
    expect(attemptRows[0]).toMatchObject({
      id: attemptId,
      attempt_number: 1,
      status: 'failed',
    });
    expect(attemptRows[1]).toMatchObject({
      attempt_number: 2,
      status: 'queued',
      stripe_idempotency_key: `ticket:${refundId}:refund:2`,
    });
    expect(attemptRows.filter(isActiveAttempt)).toHaveLength(1);

    let auditRows = await loadAudits(refundId);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      refund_id: refundId,
      from_attempt_id: attemptId,
      to_attempt_id: attemptRows[1].id,
      operator_account_id: operatorAccountId,
      request_key: `retry:${refundId}:key-A`,
    });

    const refundAfterFirst = await refunds.findById(refundId);
    expect(refundAfterFirst!.status).toBe('pending');
    expect(refundAfterFirst!.currentAttemptId).toBe(attemptRows[1].id);

    await expect(service.retry(refundId, 'key-B')).rejects.toMatchObject({
      code: ErrorCode.REFUND_NOT_RETRYABLE,
    });

    attemptRows = await loadAttempts(refundId);
    auditRows = await loadAudits(refundId);
    expect(attemptRows).toHaveLength(2);
    expect(auditRows).toHaveLength(1);

    const replay = await service.retry(refundId, 'key-A');
    expect(replay).toEqual({
      refundId,
      status: 'PENDING',
      attemptNumber: 2,
    });

    attemptRows = await loadAttempts(refundId);
    auditRows = await loadAudits(refundId);
    expect(attemptRows).toHaveLength(2);
    expect(auditRows).toHaveLength(1);
  });

  it('serializes concurrent retries so exactly one creates an attempt and audit', async () => {
    const chargeId = await seedCharge(10_000);
    const { refundId, attemptId } = await seedFailedRefund({
      chargeId,
      amountPiastres: 1_000,
      withAttempt: true,
    });

    // Both calls read the failed refund before either may enter its transaction.
    const originalFindById = refunds.findById.bind(refunds);
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    vi.spyOn(refunds, 'findById').mockImplementation(async (id: string) => {
      const row = await originalFindById(id);
      reads += 1;
      if (reads === 2) releaseReads();
      await bothRead;
      return row;
    });

    // The first writer holds the refund lock until the other reaches it.
    const originalFindByIdForUpdate = refunds.findByIdForUpdate.bind(refunds);
    let lockCalls = 0;
    let releaseSecondLock!: () => void;
    const secondLockReached = new Promise<void>((resolve) => {
      releaseSecondLock = resolve;
    });
    vi.spyOn(refunds, 'findByIdForUpdate').mockImplementation(
      async (ctx, id) => {
        lockCalls += 1;
        if (lockCalls === 2) releaseSecondLock();
        return originalFindByIdForUpdate(ctx, id);
      },
    );

    const originalMarkPending = refunds.markPendingForRetry.bind(refunds);
    vi.spyOn(refunds, 'markPendingForRetry').mockImplementation(
      async (ctx, id, newAttemptId) => {
        await secondLockReached;
        return originalMarkPending(ctx, id, newAttemptId);
      },
    );

    const results = await Promise.allSettled([
      service.retry(refundId, 'concurrent-A'),
      service.retry(refundId, 'concurrent-B'),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: ErrorCode.REFUND_NOT_RETRYABLE,
    });

    const attemptRows = await loadAttempts(refundId);
    expect(attemptRows).toHaveLength(2);
    expect(attemptRows[0]).toMatchObject({
      id: attemptId,
      status: 'failed',
      attempt_number: 1,
    });
    expect(attemptRows[1]).toMatchObject({
      status: 'queued',
      attempt_number: 2,
    });
    expect(attemptRows.filter(isActiveAttempt)).toHaveLength(1);

    const auditRows = await loadAudits(refundId);
    expect(auditRows).toHaveLength(1);
    expect([
      `retry:${refundId}:concurrent-A`,
      `retry:${refundId}:concurrent-B`,
    ]).toContain(auditRows[0].request_key);

    const refund = await refunds.findById(refundId);
    expect(refund!.status).toBe('pending');
    expect(refund!.currentAttemptId).toBe(attemptRows[1].id);
  });

  it('rejects retry when the charge is refund-blocked', async () => {
    const chargeId = await seedCharge(10_000);
    const { refundId, attemptId } = await seedFailedRefund({
      chargeId,
      amountPiastres: 1_000,
      withAttempt: true,
    });
    await ds.query(
      `UPDATE payment_charge SET refund_blocked = true WHERE id = $1`,
      [chargeId],
    );

    await expect(service.retry(refundId, 'blocked')).rejects.toMatchObject({
      code: ErrorCode.REFUND_LIMIT_EXCEEDED,
    });

    expect(await loadAttempts(refundId)).toHaveLength(1);
    expect(await loadAudits(refundId)).toHaveLength(0);
    const refund = await refunds.findById(refundId);
    expect(refund!.status).toBe('failed');
    expect(refund!.currentAttemptId).toBe(attemptId);
  });

  it('rejects retry when remaining exposure cannot cover the refund', async () => {
    const chargeId = await seedCharge(1_000);
    const { refundId, attemptId } = await seedFailedRefund({
      chargeId,
      amountPiastres: 600,
      withAttempt: true,
    });
    await unitOfWork.withTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: randomUUID(),
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 500,
        requestKey: `ticket:${randomUUID()}:refund`,
      });
    });

    await expect(service.retry(refundId, 'insufficient')).rejects.toMatchObject({
      code: ErrorCode.REFUND_LIMIT_EXCEEDED,
    });

    expect(await loadAttempts(refundId)).toHaveLength(1);
    expect(await loadAudits(refundId)).toHaveLength(0);
    const refund = await refunds.findById(refundId);
    expect(refund!.status).toBe('failed');
    expect(refund!.currentAttemptId).toBe(attemptId);
  });
});
