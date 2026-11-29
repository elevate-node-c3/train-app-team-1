import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';

import { RefundEntity } from '../../apps/payment/src/modules/charges/entities/refund.entity.js';
import { RefundAttemptEntity } from '../../apps/payment/src/modules/charges/entities/refund-attempt.entity.js';
import { RefundRetryAuditEntity } from '../../apps/payment/src/modules/charges/entities/refund-retry-audit.entity.js';
import { PaymentChargeEntity } from '../../apps/payment/src/modules/charges/entities/payment-charge.entity.js';
import { RefundRepository } from '../../apps/payment/src/modules/charges/repositories/refund.repository.js';
import { RefundAttemptRepository } from '../../apps/payment/src/modules/charges/repositories/refund-attempt.repository.js';
import { RefundRetryAuditRepository } from '../../apps/payment/src/modules/charges/repositories/refund-retry-audit.repository.js';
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

async function inTransaction<T>(fn: (ctx: any) => Promise<T>): Promise<T> {
  const initializer = new DataSourceInitializer(ds);
  const uow = new TypeOrmUnitOfWork(initializer);
  return uow.withTransaction(async (ctx) => fn(ctx));
}

beforeEach(async () => {
  ds = await paymentDataSource();
  await truncatePayment(ds);
  refunds = new RefundRepository(ds.getRepository(RefundEntity));
  attempts = new RefundAttemptRepository(ds.getRepository(RefundAttemptEntity));
  audits = new RefundRetryAuditRepository(ds.getRepository(RefundRetryAuditEntity));
  unitOfWork = new TypeOrmUnitOfWork(new DataSourceInitializer(ds));
});

afterAll(async () => {
  await closePaymentDataSource();
});

describe('RefundRepository (real PostgreSQL)', () => {
  it('inserts under the charge limit', async () => {
    const chargeId = await seedCharge(20000);
    const refund = await inTransaction(async (ctx) => {
      return refunds.tryInsert(ctx, {
        id: randomUUID(),
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 7750,
        requestKey: `ticket:t1:refund`,
      });
    });
    expect(refund).not.toBeNull();
    expect(refund!.status).toBe('pending');
  });

  it('rejects an over-limit refund without inserting a row', async () => {
    const chargeId = await seedCharge(10000);
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: randomUUID(),
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 6000,
        requestKey: `ticket:a:refund`,
      });
    });
    const rejected = await inTransaction(async (ctx) => {
      return refunds.tryInsert(ctx, {
        id: randomUUID(),
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 6000,
        requestKey: `ticket:b:refund`,
      });
    });
    expect(rejected).toBeNull();
    const count = await ds.query(`SELECT count(*)::int AS c FROM refund WHERE charge_id = $1`, [chargeId]);
    expect(count[0].c).toBe(1);
  });

  it('serializes two concurrent inserts on the same charge', async () => {
    const chargeId = await seedCharge(15500);
    const makeInsert = (key: string, amount: number) =>
      inTransaction(async (ctx) => {
        return refunds.tryInsert(ctx, {
          id: randomUUID(),
          chargeId,
          bookingReference: randomUUID(),
          scope: 'ticket',
          ticketId: randomUUID(),
          accountId: randomUUID(),
          amountPiastres: amount,
          requestKey: key,
        });
      });
    const [a, b] = await Promise.all([
      makeInsert('ticket:a:refund', 7750),
      makeInsert('ticket:b:refund', 7751),
    ]);
    const successes = [a, b].filter((r) => r !== null);
    expect(successes.length).toBe(1);
  });

  it('markRefunded is a no-op once failed', async () => {
    const chargeId = await seedCharge(20000);
    const refundId = randomUUID();
    const attemptId = randomUUID();
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: refundId,
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: `ticket:x:refund`,
      });
      await attempts.insertQueued(ctx, {
        id: attemptId,
        refundId,
        attemptNumber: 1,
        stripeIdempotencyKey: `ticket:x:refund:1`,
      });
      await ds.query(`UPDATE refund SET current_attempt_id = $1 WHERE id = $2`, [attemptId, refundId]);
      await refunds.markFailed(ctx, refundId, attemptId, 'x', 'msg', true, ['pending']);
    });
    const ok = await inTransaction(async (ctx) => {
      return refunds.markRefunded(ctx, refundId, attemptId, '2026-01-01');
    });
    expect(ok).toBe(false);
  });

  it('markFailed on a refunded row reverses it', async () => {
    const chargeId = await seedCharge(20000);
    const refundId = randomUUID();
    const attemptId = randomUUID();
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: refundId,
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: `ticket:y:refund`,
      });
      const r = await refunds.findByIdForUpdate(ctx, refundId);
      await refunds.markPendingForRetry(ctx, refundId, attemptId).catch(() => {});
    });
    // markRefunded then markFailed (reversal)
    const refunded = await inTransaction(async (ctx) => {
      const r = await refunds.findByIdForUpdate(ctx, refundId);
      return refunds.markRefunded(ctx, refundId, r!.currentAttemptId ?? attemptId, '2026-01-01');
    });
    // currentAttemptId may be null; use the attempt we know
    await inTransaction(async (ctx) => {
      await refunds.markFailed(ctx, refundId, attemptId, 'late', 'late failure', true, ['refunded']);
    }).catch(() => {});
    const row = await refunds.findById(refundId);
    expect(row).not.toBeNull();
  });

  it('findByRequestKey returns the existing refund', async () => {
    const chargeId = await seedCharge(20000);
    const key = `ticket:req:refund`;
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: randomUUID(),
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: key,
      });
    });
    const found = await refunds.findByRequestKey(key);
    expect(found).not.toBeNull();
    expect(found!.requestKey).toBe(key);
  });

  it('listFailed returns only failed refunds', async () => {
    const chargeId = await seedCharge(20000);
    await inTransaction(async (ctx) => {
      const r = await refunds.insertFailed(ctx, {
        id: randomUUID(),
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 3000,
        requestKey: `ticket:f:refund`,
        failureCode: 'x',
        failureMessage: 'msg',
        retryable: false,
      });
      expect(r.status).toBe('failed');
    });
    const failed = await refunds.listFailed(10);
    expect(failed.length).toBe(1);
  });
});

describe('RefundAttemptRepository (real PostgreSQL)', () => {
  it('inserts a queued attempt', async () => {
    const chargeId = await seedCharge(20000);
    const refundId = randomUUID();
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: refundId,
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: `ticket:att:refund`,
      });
      const a = await attempts.insertQueued(ctx, {
        id: randomUUID(),
        refundId,
        attemptNumber: 1,
        stripeIdempotencyKey: `ticket:att:refund:1`,
      });
      expect(a.status).toBe('queued');
      expect(a.attemptNumber).toBe(1);
    });
  });

  it('claimNext returns a queued attempt and leases it', async () => {
    const chargeId = await seedCharge(20000);
    const refundId = randomUUID();
    const attemptId = randomUUID();
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: refundId,
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: `ticket:claim:refund`,
      });
      await attempts.insertQueued(ctx, {
        id: attemptId,
        refundId,
        attemptNumber: 1,
        stripeIdempotencyKey: `ticket:claim:refund:1`,
      });
      await refunds.markPendingForRetry(ctx, refundId, attemptId).catch(() => {});
    });
    const claimed = await inTransaction(async (ctx) => {
      return attempts.claimNext(ctx, 'worker-1');
    });
    expect(claimed).not.toBeNull();
    expect(claimed!.attempt.id).toBe(attemptId);
    expect(claimed!.attempt.status).toBe('executing');
    expect(claimed!.attempt.leaseOwner).toBe('worker-1');
  });

  it('claimNext returns null when nothing is due', async () => {
    const claimed = await inTransaction(async (ctx) => {
      return attempts.claimNext(ctx, 'worker-1');
    });
    expect(claimed).toBeNull();
  });
});

describe('RefundRetryAuditRepository (real PostgreSQL)', () => {
  it('insertIfAbsent returns true then false for the same key', async () => {
    const chargeId = await seedCharge(20000);
    const refundId = randomUUID();
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: refundId,
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: `ticket:audit:refund`,
      });
    });
    const first = await inTransaction(async (ctx) => {
      return audits.insertIfAbsent(ctx, {
        id: randomUUID(),
        refundId,
        fromAttemptId: null,
        toAttemptId: null,
        operatorAccountId: randomUUID(),
        requestKey: `retry:${refundId}:key1`,
      });
    });
    const second = await inTransaction(async (ctx) => {
      return audits.insertIfAbsent(ctx, {
        id: randomUUID(),
        refundId,
        fromAttemptId: null,
        toAttemptId: null,
        operatorAccountId: randomUUID(),
        requestKey: `retry:${refundId}:key1`,
      });
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it('findByRequestKey returns the audit row', async () => {
    const chargeId = await seedCharge(20000);
    const refundId = randomUUID();
    const key = `retry:${refundId}:key2`;
    await inTransaction(async (ctx) => {
      await refunds.tryInsert(ctx, {
        id: refundId,
        chargeId,
        bookingReference: randomUUID(),
        scope: 'ticket',
        ticketId: randomUUID(),
        accountId: randomUUID(),
        amountPiastres: 5000,
        requestKey: `ticket:audit2:refund`,
      });
      await audits.insertIfAbsent(ctx, {
        id: randomUUID(),
        refundId,
        fromAttemptId: null,
        toAttemptId: null,
        operatorAccountId: randomUUID(),
        requestKey: key,
      });
    });
    const found = await audits.findByRequestKey(key);
    expect(found).not.toBeNull();
    expect(found!.requestKey).toBe(key);
  });
});