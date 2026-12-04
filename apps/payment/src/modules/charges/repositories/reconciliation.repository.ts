import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import type {
  GetReconciliationReportRequest,
  GetReconciliationReportResponse,
  ReconciliationAuditItem,
  ReconciliationDiscrepancyCategory,
  ReconciliationFindingItem,
  ReconciliationRunSummary,
} from '@app/contracts';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';

import { RECONCILE_ADVISORY_LOCK_ID } from '../../../config/reconciliation.settings.js';
import { ReconciliationAuditEntity } from '../entities/reconciliation-audit.entity.js';
import { ReconciliationDiscrepancyEntity } from '../entities/reconciliation-discrepancy.entity.js';
import { ReconciliationRunEntity } from '../entities/reconciliation-run.entity.js';

@Injectable()
export class ReconciliationRepository {
  constructor(
    @InjectRepository(ReconciliationRunEntity)
    private readonly runs: Repository<ReconciliationRunEntity>,
    @InjectRepository(ReconciliationDiscrepancyEntity)
    private readonly discrepancies: Repository<ReconciliationDiscrepancyEntity>,
    @InjectRepository(ReconciliationAuditEntity)
    private readonly audits: Repository<ReconciliationAuditEntity>,
  ) {}

  async withReconcileAdvisoryLock<T>(
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const runner = this.runs.manager.connection.createQueryRunner();
    await runner.connect();
    try {
      const rows = (await runner.query('SELECT pg_try_advisory_lock($1)', [
        RECONCILE_ADVISORY_LOCK_ID,
      ])) as Array<{ pg_try_advisory_lock: boolean }>;
      if (!rows[0]?.pg_try_advisory_lock) {
        return { acquired: false };
      }
      try {
        return { acquired: true, value: await fn() };
      } finally {
        await runner
          .query('SELECT pg_advisory_unlock($1)', [RECONCILE_ADVISORY_LOCK_ID])
          .catch(() => undefined);
      }
    } finally {
      await runner.release();
    }
  }

  async createRun(input: {
    id: string;
    windowType: 'recent' | 'daily';
    windowFrom: Date;
    windowTo: Date;
    graceCutoff: Date;
    actorType: 'job' | 'operator';
    actorAccountId: string | null;
    correlationId: string;
  }): Promise<ReconciliationRunSummary> {
    const entity = this.runs.create({
      id: input.id,
      windowType: input.windowType,
      windowFrom: input.windowFrom,
      windowTo: input.windowTo,
      graceCutoff: input.graceCutoff,
      status: 'running',
      actorType: input.actorType,
      actorAccountId: input.actorAccountId,
      correlationId: input.correlationId,
      stripeIntentsScanned: 0,
      stripeRefundsScanned: 0,
      findingsCount: 0,
      repairsCount: 0,
      failureReason: null,
      startedAt: new Date(),
      finishedAt: null,
    });
    const saved = await this.runs.save(entity);
    return toRunSummary(saved);
  }

  async completeRun(
    id: string,
    counts: {
      stripeIntentsScanned: number;
      stripeRefundsScanned: number;
      findingsCount: number;
      repairsCount: number;
    },
  ): Promise<void> {
    await this.runs.update(
      { id },
      {
        status: 'completed',
        stripeIntentsScanned: counts.stripeIntentsScanned,
        stripeRefundsScanned: counts.stripeRefundsScanned,
        findingsCount: counts.findingsCount,
        repairsCount: counts.repairsCount,
        finishedAt: new Date(),
      },
    );
  }

  async abortRun(
    id: string,
    failureReason: string,
    counts?: {
      stripeIntentsScanned?: number;
      stripeRefundsScanned?: number;
      findingsCount?: number;
      repairsCount?: number;
    },
  ): Promise<void> {
    await this.runs.update(
      { id },
      {
        status: 'aborted',
        failureReason,
        ...(counts?.stripeIntentsScanned !== undefined
          ? { stripeIntentsScanned: counts.stripeIntentsScanned }
          : {}),
        ...(counts?.stripeRefundsScanned !== undefined
          ? { stripeRefundsScanned: counts.stripeRefundsScanned }
          : {}),
        ...(counts?.findingsCount !== undefined
          ? { findingsCount: counts.findingsCount }
          : {}),
        ...(counts?.repairsCount !== undefined
          ? { repairsCount: counts.repairsCount }
          : {}),
        finishedAt: new Date(),
      },
    );
  }

  async recordFindingOrRepair(
    ctx: TransactionContext,
    input: {
      runId: string;
      discrepancyKey: string;
      category: ReconciliationDiscrepancyCategory;
      action: 'found' | 'repaired' | 'flagged' | 'aborted';
      bookingReference: string | null;
      paymentReference: string | null;
      refundId: string | null;
      stripeObjectId: string | null;
      reason: string;
      beforeState: Record<string, unknown>;
      afterState: Record<string, unknown> | null;
      actorType: 'job' | 'operator';
      actorAccountId: string | null;
      correlationId: string;
    },
  ): Promise<{ isNewAction: boolean }> {
    const em = entityManagerOf(ctx);
    const existing = await em.getRepository(ReconciliationDiscrepancyEntity).findOne({
      where: { discrepancyKey: input.discrepancyKey },
      lock: { mode: 'pessimistic_write' },
    });

    const targetStatus =
      input.action === 'repaired'
        ? 'repaired'
        : input.action === 'flagged'
          ? 'flagged'
          : 'open';

    const alreadyRecordedForAction =
      existing !== null &&
      ((input.action === 'repaired' && existing.status === 'repaired') ||
        (input.action === 'flagged' &&
          (existing.status === 'flagged' || existing.status === 'repaired')) ||
        (input.action === 'found' && existing !== null));

    const now = new Date();
    const discrepancyRepo = em.getRepository(ReconciliationDiscrepancyEntity);
    if (!existing) {
      await discrepancyRepo.save(
        discrepancyRepo.create({
          id: randomUUID(),
          discrepancyKey: input.discrepancyKey,
          category: input.category,
          status: targetStatus,
          bookingReference: nullableUuid(input.bookingReference),
          paymentReference: nullableUuid(input.paymentReference),
          refundId: nullableUuid(input.refundId),
          stripeObjectId: input.stripeObjectId,
          reason: input.reason,
          beforeState: input.beforeState,
          afterState: input.afterState,
          actorType: input.actorType,
          actorAccountId: input.actorAccountId,
          firstDetectedAt: now,
          lastDetectedAt: now,
          repairedAt: input.action === 'repaired' ? now : null,
        }),
      );
    } else {
      const nextStatus =
        existing.status === 'repaired' && targetStatus !== 'repaired'
          ? 'repaired'
          : targetStatus;
      existing.status = nextStatus;
      existing.reason = input.reason;
      existing.afterState = input.afterState ?? existing.afterState;
      existing.lastDetectedAt = now;
      if (input.action === 'repaired' && !existing.repairedAt) {
        existing.repairedAt = now;
      }
      await discrepancyRepo.save(existing);
    }

    if (!alreadyRecordedForAction) {
      const auditRepo = em.getRepository(ReconciliationAuditEntity);
      await auditRepo.save(
        auditRepo.create({
          id: randomUUID(),
          runId: input.runId,
          discrepancyKey: input.discrepancyKey,
          category: input.category,
          action: input.action,
          bookingReference: nullableUuid(input.bookingReference),
          paymentReference: nullableUuid(input.paymentReference),
          refundId: nullableUuid(input.refundId),
          stripeObjectId: input.stripeObjectId,
          reason: input.reason,
          beforeState: input.beforeState,
          afterState: input.afterState,
          actorType: input.actorType,
          actorAccountId: input.actorAccountId,
          correlationId: input.correlationId,
          occurredAt: now,
        }),
      );
    }

    return { isNewAction: !alreadyRecordedForAction };
  }

  async getReport(
    filter: GetReconciliationReportRequest,
  ): Promise<GetReconciliationReportResponse> {
    const limit = filter.limit && filter.limit > 0 ? Math.min(filter.limit, 500) : 100;

    const runsQb = this.runs
      .createQueryBuilder('r')
      .orderBy('r.startedAt', 'DESC')
      .take(Math.min(limit, 50));
    if (filter.fromIso) {
      runsQb.andWhere('r.startedAt >= :from', { from: new Date(filter.fromIso) });
    }
    if (filter.toIso) {
      runsQb.andWhere('r.startedAt <= :to', { to: new Date(filter.toIso) });
    }
    if (filter.actorType) {
      runsQb.andWhere('r.actorType = :actorType', { actorType: filter.actorType });
    }

    const auditsQb = this.audits
      .createQueryBuilder('a')
      .orderBy('a.occurredAt', 'DESC')
      .take(limit);
    if (filter.fromIso) {
      auditsQb.andWhere('a.occurredAt >= :from', { from: new Date(filter.fromIso) });
    }
    if (filter.toIso) {
      auditsQb.andWhere('a.occurredAt <= :to', { to: new Date(filter.toIso) });
    }
    if (filter.category) {
      auditsQb.andWhere('a.category = :category', { category: filter.category });
    }
    if (filter.action) {
      auditsQb.andWhere('a.action = :action', { action: filter.action });
    }
    if (filter.actorType) {
      auditsQb.andWhere('a.actorType = :actorType', { actorType: filter.actorType });
    }

    const findingsQb = this.discrepancies
      .createQueryBuilder('d')
      .orderBy('d.lastDetectedAt', 'DESC')
      .take(limit);
    if (filter.category) {
      findingsQb.andWhere('d.category = :category', { category: filter.category });
    }
    if (filter.actorType) {
      findingsQb.andWhere('d.actorType = :actorType', { actorType: filter.actorType });
    }

    const [runs, audits, findings] = await Promise.all([
      runsQb.getMany(),
      auditsQb.getMany(),
      findingsQb.getMany(),
    ]);

    return {
      runs: runs.map(toRunSummary),
      entries: audits.map(toAuditItem),
      findings: findings.map(toFindingItem),
    };
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function nullableUuid(value: string | null | undefined): string | null {
  return value && UUID_RE.test(value) ? value : null;
}

function toRunSummary(row: ReconciliationRunEntity): ReconciliationRunSummary {
  return {
    id: row.id,
    windowType: row.windowType,
    windowFrom: row.windowFrom.toISOString(),
    windowTo: row.windowTo.toISOString(),
    graceCutoff: row.graceCutoff.toISOString(),
    status: row.status,
    actorType: row.actorType,
    actorAccountId: row.actorAccountId ?? '',
    correlationId: row.correlationId,
    stripeIntentsScanned: row.stripeIntentsScanned,
    stripeRefundsScanned: row.stripeRefundsScanned,
    findingsCount: row.findingsCount,
    repairsCount: row.repairsCount,
    failureReason: row.failureReason ?? '',
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : '',
  };
}

function toAuditItem(row: ReconciliationAuditEntity): ReconciliationAuditItem {
  return {
    id: row.id,
    runId: row.runId,
    discrepancyKey: row.discrepancyKey,
    category: row.category,
    action: row.action,
    bookingReference: row.bookingReference ?? '',
    paymentReference: row.paymentReference ?? '',
    refundId: row.refundId ?? '',
    stripeObjectId: row.stripeObjectId ?? '',
    reason: row.reason,
    beforeStateJson: JSON.stringify(row.beforeState ?? {}),
    afterStateJson: JSON.stringify(row.afterState ?? {}),
    actorType: row.actorType,
    actorAccountId: row.actorAccountId ?? '',
    correlationId: row.correlationId,
    occurredAt: row.occurredAt.toISOString(),
  };
}

function toFindingItem(
  row: ReconciliationDiscrepancyEntity,
): ReconciliationFindingItem {
  return {
    id: row.id,
    discrepancyKey: row.discrepancyKey,
    category: row.category,
    status: row.status,
    bookingReference: row.bookingReference ?? '',
    paymentReference: row.paymentReference ?? '',
    refundId: row.refundId ?? '',
    stripeObjectId: row.stripeObjectId ?? '',
    reason: row.reason,
    beforeStateJson: JSON.stringify(row.beforeState ?? {}),
    afterStateJson: JSON.stringify(row.afterState ?? {}),
    actorType: row.actorType,
    actorAccountId: row.actorAccountId ?? '',
    firstDetectedAt: row.firstDetectedAt.toISOString(),
    lastDetectedAt: row.lastDetectedAt.toISOString(),
    repairedAt: row.repairedAt ? row.repairedAt.toISOString() : '',
  };
}
