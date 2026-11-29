import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import { RefundRetryAuditEntity } from '../entities/refund-retry-audit.entity.js';

@Injectable()
export class RefundRetryAuditRepository {
  constructor(
    @InjectRepository(RefundRetryAuditEntity)
    private readonly audits: Repository<RefundRetryAuditEntity>,
  ) {}

  async insertIfAbsent(
    ctx: TransactionContext,
    input: {
      id: string;
      refundId: string;
      fromAttemptId: string | null;
      toAttemptId: string | null;
      operatorAccountId: string;
      requestKey: string;
    },
  ): Promise<boolean> {
    const em = entityManagerOf(ctx);
    const result = await em
      .getRepository(RefundRetryAuditEntity)
      .createQueryBuilder()
      .insert()
      .into(RefundRetryAuditEntity)
      .values({
        id: input.id,
        refundId: input.refundId,
        fromAttemptId: input.fromAttemptId,
        toAttemptId: input.toAttemptId,
        operatorAccountId: input.operatorAccountId,
        requestKey: input.requestKey,
      })
      .orIgnore()
      .execute();
    return (result.raw?.length ?? 0) > 0;
  }

  async findByRequestKey(requestKey: string): Promise<RefundRetryAuditEntity | null> {
    return (await this.audits.findOne({ where: { requestKey } })) ?? null;
  }
}