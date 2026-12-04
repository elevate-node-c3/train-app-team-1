import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type { RefundSource } from '@app/contracts';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import { RefundEntity } from '../entities/refund.entity.js';

@Injectable()
export class RefundRepository {
  constructor(
    @InjectRepository(RefundEntity)
    private readonly refunds: Repository<RefundEntity>,
  ) {}

  async tryInsert(
    ctx: TransactionContext,
    input: {
      id: string;
      chargeId: string;
      bookingReference: string;
      scope: 'ticket' | 'booking';
      ticketId: string | null;
      accountId: string;
      amountPiastres: number;
      requestKey: string;
      source?: RefundSource;
    },
  ): Promise<RefundEntity | null> {
    const em = entityManagerOf(ctx);
    const rows = await em.query(
      `SELECT amount_piastres, refund_blocked FROM payment_charge WHERE id = $1 FOR UPDATE`,
      [input.chargeId],
    );
    const charge = (rows as { amount_piastres: number; refund_blocked: boolean }[])[0];
    if (!charge || charge.refund_blocked) return null;

    const sumRows = await em.query(
      `SELECT COALESCE(SUM(amount_piastres), 0)::int AS total
         FROM refund WHERE charge_id = $1 AND status <> 'failed'`,
      [input.chargeId],
    );
    const exposure = (sumRows as { total: number }[])[0]?.total ?? 0;
    if (exposure + input.amountPiastres > charge.amount_piastres) return null;

    const refund = em.getRepository(RefundEntity).create({
      id: input.id,
      chargeId: input.chargeId,
      bookingReference: input.bookingReference,
      scope: input.scope,
      ticketId: input.ticketId,
      accountId: input.accountId,
      amountPiastres: input.amountPiastres,
      status: 'pending',
      requestKey: input.requestKey,
      source: input.source ?? 'ticket_cancellation',
      currentAttemptId: null,
      retryable: false,
      refundedAtCairoDate: null,
    });
    await em.getRepository(RefundEntity).save(refund);
    return refund;
  }

  async insertFailed(
    ctx: TransactionContext,
    input: {
      id: string;
      chargeId: string;
      bookingReference: string;
      scope: 'ticket' | 'booking';
      ticketId: string | null;
      accountId: string;
      amountPiastres: number;
      requestKey: string;
      failureCode: string;
      failureMessage: string;
      retryable: boolean;
      source?: RefundSource;
    },
  ): Promise<RefundEntity> {
    const em = entityManagerOf(ctx);
    const refund = em.getRepository(RefundEntity).create({
      id: input.id,
      chargeId: input.chargeId,
      bookingReference: input.bookingReference,
      scope: input.scope,
      ticketId: input.ticketId,
      accountId: input.accountId,
      amountPiastres: input.amountPiastres,
      status: 'failed',
      requestKey: input.requestKey,
      source: input.source ?? 'ticket_cancellation',
      currentAttemptId: null,
      failureCode: input.failureCode,
      failureMessage: input.failureMessage,
      retryable: input.retryable,
      refundedAtCairoDate: null,
    });
    await em.getRepository(RefundEntity).save(refund);
    return refund;
  }

  async findByRequestKey(requestKey: string): Promise<RefundEntity | null> {
    return (await this.refunds.findOne({ where: { requestKey } })) ?? null;
  }

  async findById(id: string): Promise<RefundEntity | null> {
    return (await this.refunds.findOne({ where: { id } })) ?? null;
  }

  async findByIdForUpdate(ctx: TransactionContext, id: string): Promise<RefundEntity | null> {
    const em = entityManagerOf(ctx);
    return (
      (await em.getRepository(RefundEntity).findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      })) ?? null
    );
  }

  async markRefunded(
    ctx: TransactionContext,
    id: string,
    currentAttemptId: string,
    refundedAtCairoDate: string,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em.getRepository(RefundEntity).update(
      { id, currentAttemptId, status: 'pending' },
      { status: 'refunded', refundedAtCairoDate, failureCode: null, failureMessage: null, retryable: false, updatedAt: new Date() },
    );
    return (result.affected ?? 0) > 0;
  }

  async markFailed(
    ctx: TransactionContext,
    id: string,
    currentAttemptId: string,
    failureCode: string,
    failureMessage: string,
    retryable: boolean,
    allowedFrom: Array<'pending' | 'refunded'>,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundEntity)
      .createQueryBuilder()
      .update()
      .set({ status: 'failed', failureCode, failureMessage, retryable, updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('current_attempt_id = :currentAttemptId', { currentAttemptId })
      .andWhere('status IN (:...allowedFrom)', { allowedFrom })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async markRefundedAfterReconciliation(
    ctx: TransactionContext,
    id: string,
    currentAttemptId: string,
    refundedAtCairoDate: string,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundEntity)
      .createQueryBuilder()
      .update()
      .set({ status: 'refunded', refundedAtCairoDate, failureCode: null, failureMessage: null, retryable: false, updatedAt: () => 'now()' })
      .where('id = :id', { id })
      .andWhere('current_attempt_id = :currentAttemptId', { currentAttemptId })
      .andWhere("status = 'failed'")
      .execute();
    return (result.affected ?? 0) > 0;
  }

  async listFailed(limit: number): Promise<RefundEntity[]> {
    return this.refunds.find({
      where: { status: 'failed' },
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }

  async setCurrentAttempt(
    ctx: TransactionContext,
    refundId: string,
    attemptId: string,
  ): Promise<void> {
    const em = entityManagerOf(ctx);
    await em.getRepository(RefundEntity).update(
      { id: refundId },
      { currentAttemptId: attemptId, updatedAt: new Date() },
    );
  }

  async markPendingForRetry(
    ctx: TransactionContext,
    id: string,
    newAttemptId: string,
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em.getRepository(RefundEntity).update(
      { id, status: 'failed' },
      { status: 'pending', currentAttemptId: newAttemptId, failureCode: null, failureMessage: null, retryable: false, updatedAt: new Date() },
    );
    return (result.affected ?? 0) > 0;
  }

  async markChargeFullyRefunded(
    ctx: TransactionContext,
    chargeId: string,
    amountPiastres: number,
  ): Promise<void> {
    const em = entityManagerOf(ctx);
    await em.query(
      `UPDATE payment_charge SET status = 'refunded', refund_amount_piastres = $2
        WHERE id = $1 AND status = 'succeeded'`,
      [chargeId, amountPiastres],
    );
  }

  async chargeExposure(
    ctx: TransactionContext,
    chargeId: string,
  ): Promise<{ amountPiastres: number; refundBlocked: boolean; exposure: number }> {
    const em = entityManagerOf(ctx);
    const chargeRows = await em.query(
      'SELECT refund_blocked, amount_piastres FROM payment_charge WHERE id = $1 FOR UPDATE',
      [chargeId],
    );
    const chargeRow = (chargeRows as { refund_blocked: boolean; amount_piastres: number }[])[0];
    const sumRows = await em.query(
      "SELECT COALESCE(SUM(amount_piastres),0)::int AS total FROM refund WHERE charge_id = $1 AND status <> 'failed'",
      [chargeId],
    );
    const exposure = (sumRows as { total: number }[])[0]?.total ?? 0;
    return {
      amountPiastres: chargeRow?.amount_piastres ?? 0,
      refundBlocked: chargeRow?.refund_blocked ?? false,
      exposure,
    };
  }

  async markChargeBlocked(ctx: TransactionContext, chargeId: string): Promise<void> {
    const em = entityManagerOf(ctx);
    await em.query(
      `UPDATE payment_charge SET refund_blocked = true WHERE id = $1`,
      [chargeId],
    );
  }

  async listForReconciliation(input: {
    from: Date;
    to: Date;
    refundIds?: readonly string[];
  }): Promise<RefundEntity[]> {
    const ids = [...new Set((input.refundIds ?? []).filter((id) => UUID_RE.test(id)))];
    const qb = this.refunds.createQueryBuilder('r');
    qb.where("r.status = 'pending'").orWhere(
      '(r.created_at >= :from AND r.created_at <= :to)',
      { from: input.from, to: input.to },
    );
    if (ids.length > 0) {
      qb.orWhere('r.id IN (:...ids)', { ids });
    }
    return qb.orderBy('r.created_at', 'ASC').getMany();
  }

  async findStatusByLookup(input: {
    refundId?: string;
    requestKey?: string;
    ticketId?: string;
  }): Promise<RefundEntity | null> {
    if (input.refundId && UUID_RE.test(input.refundId)) {
      const byId = await this.refunds.findOne({ where: { id: input.refundId } });
      if (byId) return byId;
    }
    if (input.requestKey) {
      const byKey = await this.refunds.findOne({
        where: { requestKey: input.requestKey },
      });
      if (byKey) return byKey;
    }
    if (input.ticketId && UUID_RE.test(input.ticketId)) {
      return (
        (await this.refunds.findOne({
          where: { ticketId: input.ticketId },
          order: { createdAt: 'DESC' },
        })) ?? null
      );
    }
    return null;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;