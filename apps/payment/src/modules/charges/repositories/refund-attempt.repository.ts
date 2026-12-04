import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, type Repository } from 'typeorm';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import { RefundAttemptEntity } from '../entities/refund-attempt.entity.js';
import type { Charge } from '../types/charge.types.js';
import { PaymentChargeEntity } from '../entities/payment-charge.entity.js';
import { RefundEntity } from '../entities/refund.entity.js';

@Injectable()
export class RefundAttemptRepository {
  constructor(
    @InjectRepository(RefundAttemptEntity)
    private readonly attempts: Repository<RefundAttemptEntity>,
  ) {}

  async markDispatched(ctx: TransactionContext, id: string): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundAttemptEntity)
      .createQueryBuilder()
      .update()
      .set({ dispatchedAt: () => 'now()', firstSubmittedAt: () => 'COALESCE(first_submitted_at, now())', updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('dispatched_at IS NULL')
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async insertQueued(
    ctx: TransactionContext,
    input: { id: string; refundId: string; attemptNumber: number; stripeIdempotencyKey: string },
  ): Promise<RefundAttemptEntity> {
    const em = entityManagerOf(ctx);
    const attempt = em.getRepository(RefundAttemptEntity).create({
      id: input.id,
      refundId: input.refundId,
      attemptNumber: input.attemptNumber,
      status: 'queued',
      stripeIdempotencyKey: input.stripeIdempotencyKey,
      stripeRefundId: null,
      stripeStatus: null,
      stripeResponse: null,
      failureCode: null,
      failureMessage: null,
      retryable: false,
      leaseOwner: null,
      leaseUntil: null,
      nextAttemptAt: new Date(),
      attemptCount: 0,
      dispatchedAt: null,
      firstSubmittedAt: null,
    });
    await em.getRepository(RefundAttemptEntity).save(attempt);
    return attempt;
  }

  async claimNext(
    ctx: TransactionContext,
    workerId: string,
  ): Promise<{ attempt: RefundAttemptEntity; refund: RefundEntity; charge: Charge } | null> {
    const em = entityManagerOf(ctx);
    const rows = await em.query(
      `WITH due AS (
         SELECT a.id FROM refund_attempt a
          WHERE (a.status = 'queued' OR (a.status = 'executing' AND a.lease_until < now()))
            AND a.next_attempt_at <= now()
            AND (a.lease_until IS NULL OR a.lease_until < now())
          ORDER BY a.next_attempt_at, a.created_at
          FOR UPDATE SKIP LOCKED
          LIMIT 1
       )
       UPDATE refund_attempt a
          SET status = 'executing',
              lease_owner = $1,
              lease_until = now() + interval '30 seconds',
              attempt_count = a.attempt_count + 1,
              updated_at = now()
        FROM due WHERE a.id = due.id
       RETURNING a.*`,
      [workerId],
    );
    const raw = rows as unknown;
    const attemptRow = Array.isArray(raw) && Array.isArray(raw[0])
      ? (raw[0] as Record<string, unknown>[])[0]
      : (raw as Record<string, unknown>[])[0];
    if (!attemptRow) return null;

    const attempt = await em.getRepository(RefundAttemptEntity).findOne({
      where: { id: String(attemptRow.id) },
    });
    if (!attempt) return null;
    const refund = await em.getRepository(RefundEntity).findOne({
      where: { id: attempt.refundId },
    });
    if (!refund) return null;
    const charge = await em.getRepository(PaymentChargeEntity).findOne({
      where: { id: refund.chargeId },
    });
    if (!charge) return null;
    return { attempt, refund, charge: charge as unknown as Charge };
  }

  async markSubmitted(
    ctx: TransactionContext,
    id: string,
    stripeRefundId: string,
    stripeStatus: string,
    stripeResponse: Record<string, unknown> | null,
    workerId: string,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundAttemptEntity)
      .createQueryBuilder()
      .update()
      .set({
        status: 'submitted',
        stripeRefundId,
        stripeStatus,
        stripeResponse: (stripeResponse ?? null) as any,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere('status = :status', { status: 'executing' })
      .andWhere('lease_owner = :workerId', { workerId })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** Record a late webhook on an old attempt without moving its terminal state. */
  async recordStripeObservation(
    ctx: TransactionContext,
    id: string,
    stripeStatus: string,
    stripeResponse: Record<string, unknown> | null,
  ): Promise<void> {
    const em = entityManagerOf(ctx);
    await em.getRepository(RefundAttemptEntity).update(
      { id },
      {
        stripeStatus,
        stripeResponse: (stripeResponse ?? null) as any,
        updatedAt: () => 'now()',
      },
    );
  }

  async markSucceeded(
    ctx: TransactionContext,
    id: string,
    stripeStatus: string,
    stripeResponse: Record<string, unknown> | null,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundAttemptEntity)
      .update(
        { id, status: 'submitted' },
        { status: 'succeeded', stripeStatus, stripeResponse: (stripeResponse ?? null) as any, leaseOwner: null, leaseUntil: null, updatedAt: new Date() },
      );
    return (result.affected ?? 0) > 0;
  }

  /**
   * Not scoped to the lease owner, unlike markSubmitted: the webhook and
   * reconciliation paths reach an attempt they never leased, and the status
   * guard below is what keeps the transition one-way.
   */
  async markFailed(
    ctx: TransactionContext,
    id: string,
    failureCode: string,
    failureMessage: string,
    retryable: boolean,
    stripeStatus: string | null,
    stripeResponse: Record<string, unknown> | null,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundAttemptEntity)
      .createQueryBuilder()
      .update()
      .set({
        status: 'failed',
        failureCode,
        failureMessage,
        retryable,
        stripeStatus: stripeStatus ?? undefined,
        stripeResponse: (stripeResponse ?? null) as any,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere('status IN (:...statuses)', { statuses: ['queued', 'executing', 'submitted'] })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async requeueAmbiguous(
    ctx: TransactionContext,
    id: string,
    failureCode: string,
    failureMessage: string,
    nextAttemptAt: Date,
    workerId: string,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundAttemptEntity)
      .createQueryBuilder()
      .update()
      .set({
        status: 'queued',
        failureCode,
        failureMessage,
        nextAttemptAt,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere('status = :status', { status: 'executing' })
      .andWhere('lease_owner = :workerId', { workerId })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async findByStripeRefundId(stripeRefundId: string): Promise<RefundAttemptEntity | null> {
    return (await this.attempts.findOne({ where: { stripeRefundId } })) ?? null;
  }

  async findById(id: string): Promise<RefundAttemptEntity | null> {
    return (await this.attempts.findOne({ where: { id } })) ?? null;
  }

  async findReconciliationCandidates(
    ctx: TransactionContext,
  ): Promise<RefundAttemptEntity[]> {
    const em = entityManagerOf(ctx);
    return em.getRepository(RefundAttemptEntity).find({
      where: [{ status: 'executing' }, { status: 'submitted' }],
      order: { createdAt: 'ASC' },
      take: 20,
    });
  }

  async claimReconciliationLease(
    ctx: TransactionContext,
    id: string,
    workerId: string,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundAttemptEntity)
      .createQueryBuilder()
      .update()
      .set({ leaseOwner: workerId, leaseUntil: () => "now() + interval '30 seconds'", updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('(lease_until IS NULL OR lease_until < now())')
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async releaseReconciliationLease(
    ctx: TransactionContext,
    id: string,
    workerId: string,
  ): Promise<void> {
    const em = entityManagerOf(ctx);
    await em
      .getRepository(RefundAttemptEntity)
      .update({ id, leaseOwner: workerId }, { leaseOwner: null, leaseUntil: null, updatedAt: new Date() });
  }

  async findLatestByRefundIds(
    refundIds: readonly string[],
  ): Promise<RefundAttemptEntity[]> {
    const ids = [...new Set(refundIds.filter(Boolean))];
    if (ids.length === 0) return [];
    return this.attempts.find({
      where: { refundId: In(ids) },
      order: { attemptNumber: 'DESC' },
    });
  }
}