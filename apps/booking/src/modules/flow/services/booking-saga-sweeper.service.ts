import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  BOOKING_SAGA_SWEPT_EVENT_TYPE,
  BOOKING_SAGA_SWEPT_VERSION,
  ErrorCode,
  type BookingSagaSweptEvent,
  type GetSagaSweepReportRequest,
  type GetSagaSweepReportResponse,
  type ListParkedSagasResponse,
  type ParkedSagaSummary,
  type RunSagaSweepResponse,
  type SagaSweepItem,
  type UnparkSagaRequest,
  type UnparkSagaResponse,
} from '@app/contracts';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';

import {
  MAX_SAGA_ATTEMPTS,
  OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS,
  OPS2_DISCOVERING_OVERDUE_SECONDS,
  OPS2_MAX_SWEEP_ATTEMPTS,
  SAGA_AWAITING_PAYMENT_MARGIN_SECONDS,
} from '../../../config/saga-sweeper.settings.js';
import { BookingFlowError } from '../booking-flow-error.js';
import {
  BookingFlowRepository,
  type OverdueBookingFlowRow,
} from '../repositories/booking-flow.repository.js';
import { TripDisruptionRepository } from '../repositories/trip-disruption.repository.js';
import { BookingConfirmationService } from './booking-confirmation.service.js';
import { BookingFlowService } from './booking-flow.service.js';
import { TripDisruptionService } from './trip-disruption.service.js';

export const SWEEPER_TUNING_OPTIONS = Symbol('SWEEPER_TUNING_OPTIONS');

export interface SweeperTuningOptions {
  lockRetryMs?: number;
  manualWaitTimeoutMs?: number;
}

@Injectable()
export class BookingSagaSweeperService {
  private readonly logger = new Logger(BookingSagaSweeperService.name);

  constructor(
    private readonly repository: BookingFlowRepository,
    private readonly disruptionRepo: TripDisruptionRepository,
    private readonly flow: BookingFlowService,
    private readonly confirmation: BookingConfirmationService,
    private readonly disruptionService: TripDisruptionService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
    @Optional()
    @Inject(SWEEPER_TUNING_OPTIONS)
    private readonly options?: SweeperTuningOptions,
  ) {}

  async sweepScheduled(
    correlationId: string = randomUUID(),
  ): Promise<RunSagaSweepResponse | null> {
    const res = await this.repository.withSweepAdvisoryLock(() =>
      this.runSweep('job', null, correlationId),
    );
    return res.acquired ? res.value : null;
  }

  async sweepManual(input: {
    actorAccountId?: string;
    correlationId?: string;
  }): Promise<RunSagaSweepResponse> {
    const retryMs = this.options?.lockRetryMs ?? 50;
    const waitMs = this.options?.manualWaitTimeoutMs ?? 5_000;
    const deadline = Date.now() + waitMs;
    const correlationId = input.correlationId || randomUUID();

    while (true) {
      const res = await this.repository.withSweepAdvisoryLock(() =>
        this.runSweep('operator', input.actorAccountId || null, correlationId),
      );
      if (res.acquired) {
        return res.value;
      }
      if (Date.now() >= deadline) {
        throw new BookingFlowError(
          ErrorCode.CONFLICT,
          [],
          'A saga sweep is already in progress',
        );
      }
      await sleep(retryMs);
    }
  }

  async parkIfExhausted(input: {
    id: string;
    flowState: string;
    sagaStep?: string | null;
    attempts: number;
    reason: string;
    correlationId?: string;
  }): Promise<boolean> {
    if (input.attempts < MAX_SAGA_ATTEMPTS) return false;
    const parked = await this.repository.parkBookingDraft(
      input.id,
      input.reason,
    );
    if (!parked) return false;
    await this.recordAuditAndEvent({
      sweepRunId: randomUUID(),
      targetType: 'booking_draft',
      targetId: input.id,
      flowStateBefore: input.flowState,
      sagaStepBefore: input.sagaStep ?? null,
      flowStateAfter: input.flowState,
      sagaStepAfter: input.sagaStep ?? null,
      action: 'parked',
      reason: input.reason,
      attempts: input.attempts,
      actorType: 'job',
      actorAccountId: null,
      correlationId: input.correlationId || randomUUID(),
    });
    this.logger.error(
      `PARKED saga for booking ${input.id} at ${input.flowState} after ${input.attempts} attempts: ${input.reason}`,
    );
    return true;
  }

  async listParked(limit = 100): Promise<ListParkedSagasResponse> {
    const safeLimit = limit > 0 ? Math.min(limit, 500) : 100;
    const [drafts, runs] = await Promise.all([
      this.repository.listParkedBookingDrafts(safeLimit),
      this.disruptionRepo.listParkedCancellationRuns(safeLimit),
    ]);
    const items: ParkedSagaSummary[] = [...drafts, ...runs]
      .sort((a, b) => b.parkedAt.localeCompare(a.parkedAt))
      .slice(0, safeLimit);
    return { items };
  }

  async unpark(
    request: UnparkSagaRequest,
    correlationId: string = randomUUID(),
  ): Promise<UnparkSagaResponse> {
    const actorAccountId = request.actorAccountId || null;

    if (request.targetType !== 'trip_cancellation_run') {
      const draft = await this.repository.unparkBookingDraft(request.targetId);
      if (draft) {
        await this.recordAuditAndEvent({
          sweepRunId: randomUUID(),
          targetType: 'booking_draft',
          targetId: draft.id,
          flowStateBefore: draft.flowState,
          sagaStepBefore: draft.sagaStep,
          flowStateAfter: draft.flowState,
          sagaStepAfter: draft.sagaStep,
          action: 'unparked',
          reason: draft.parkedReason || 'Operator unparked booking saga',
          attempts: 0,
          actorType: 'operator',
          actorAccountId,
          correlationId,
        });
        return {
          targetType: 'booking_draft',
          targetId: draft.id,
          status: 'unparked',
          flowState: draft.flowState,
        };
      }
    }

    if (request.targetType !== 'booking_draft') {
      const run = await this.disruptionRepo.unparkCancellationRun(
        request.targetId,
      );
      if (run) {
        await this.recordAuditAndEvent({
          sweepRunId: randomUUID(),
          targetType: 'trip_cancellation_run',
          targetId: run.cancellationId,
          flowStateBefore: run.status,
          sagaStepBefore: run.status,
          flowStateAfter: run.status,
          sagaStepAfter: run.status,
          action: 'unparked',
          reason:
            run.parkedReason || 'Operator unparked trip cancellation run',
          attempts: 0,
          actorType: 'operator',
          actorAccountId,
          correlationId,
        });
        return {
          targetType: 'trip_cancellation_run',
          targetId: run.cancellationId,
          status: 'unparked',
          flowState: run.status,
        };
      }
    }

    throw new BookingFlowError(
      ErrorCode.RESOURCE_NOT_FOUND,
      [],
      `Parked saga ${request.targetId} not found`,
    );
  }

  async getReport(
    request: GetSagaSweepReportRequest,
  ): Promise<GetSagaSweepReportResponse> {
    const [sweeps, { items: parked }] = await Promise.all([
      this.repository.listSweepAudit(request),
      this.listParked(request.limit),
    ]);
    return { sweeps, parked };
  }

  private async runSweep(
    actorType: 'job' | 'operator',
    actorAccountId: string | null,
    correlationId: string,
  ): Promise<RunSagaSweepResponse> {
    const sweepRunId = randomUUID();
    const items: SagaSweepItem[] = [];
    let resumedCount = 0;
    let compensatedCount = 0;
    let parkedCount = 0;

    // 1. Expire holds past due (+ awaiting_payment safety margin) and compensate immediately.
    const newlyExpired = await this.repository.expireOverdueFlows(
      SAGA_AWAITING_PAYMENT_MARGIN_SECONDS,
    );
    for (const row of newlyExpired) {
      try {
        await this.flow.compensate(row.id);
        await this.recordAuditAndEvent({
          sweepRunId,
          targetType: 'booking_draft',
          targetId: row.id,
          flowStateBefore: row.flowStateBefore,
          sagaStepBefore: null,
          flowStateAfter: 'expired',
          sagaStepAfter: null,
          action: 'compensated',
          reason: 'Hold expired without payment past safety margin',
          attempts: 1,
          actorType,
          actorAccountId,
          correlationId,
        });
        items.push({
          targetType: 'booking_draft',
          targetId: row.id,
          action: 'compensated',
          flowStateBefore: row.flowStateBefore,
          flowStateAfter: 'expired',
          reason: 'Hold expired without payment past safety margin',
        });
        compensatedCount += 1;
      } catch (error: unknown) {
        this.logger.warn(
          `Expired booking ${row.id} compensation deferred: ${errorMessageOf(error)}`,
        );
      }
    }

    // 2. Sweep overdue active or uncompensated booking sagas.
    const overdueFlows = await this.repository.findOverdueActiveFlows();
    for (const row of overdueFlows) {
      const outcome = await this.sweepBookingRow(
        row,
        sweepRunId,
        actorType,
        actorAccountId,
        correlationId,
      );
      if (!outcome) continue;
      items.push(outcome.item);
      if (outcome.item.action === 'resumed') resumedCount += 1;
      if (outcome.item.action === 'compensated') compensatedCount += 1;
      if (outcome.item.action === 'parked') parkedCount += 1;
    }

    // 3. Sweep overdue OPS-2 trip cancellation runs.
    const overdueRuns = await this.disruptionRepo.findOverdueCancellationRuns({
      discoveringOverdueSeconds: OPS2_DISCOVERING_OVERDUE_SECONDS,
      awaitingRefundsOverdueSeconds: OPS2_AWAITING_REFUNDS_OVERDUE_SECONDS,
    });
    for (const run of overdueRuns) {
      const attempts = Number(run.sweep_attempts ?? 0);
      if (attempts >= OPS2_MAX_SWEEP_ATTEMPTS) {
        const parked = await this.disruptionRepo.recordSweepFailureAndMaybePark(
          run.cancellation_id,
          OPS2_MAX_SWEEP_ATTEMPTS,
          run.last_sweep_error ||
            `Trip cancellation stuck at ${run.status} past overdue threshold`,
        );
        if (parked?.parked) {
          const reason =
            run.last_sweep_error ||
            `Trip cancellation stuck at ${run.status} after ${attempts} attempts`;
          await this.recordAuditAndEvent({
            sweepRunId,
            targetType: 'trip_cancellation_run',
            targetId: run.cancellation_id,
            flowStateBefore: run.status,
            sagaStepBefore: run.status,
            flowStateAfter: run.status,
            sagaStepAfter: run.status,
            action: 'parked',
            reason,
            attempts: parked.attempts,
            actorType,
            actorAccountId,
            correlationId,
          });
          items.push({
            targetType: 'trip_cancellation_run',
            targetId: run.cancellation_id,
            action: 'parked',
            flowStateBefore: run.status,
            flowStateAfter: run.status,
            reason,
          });
          parkedCount += 1;
        }
        continue;
      }

      try {
        if (run.status === 'awaiting_refunds') {
          const reason =
            'OPS-2 refunds still pending beyond expected settlement window';
          const result =
            await this.disruptionRepo.recordSweepFailureAndMaybePark(
              run.cancellation_id,
              OPS2_MAX_SWEEP_ATTEMPTS,
              reason,
            );
          if (result?.parked) {
            await this.recordAuditAndEvent({
              sweepRunId,
              targetType: 'trip_cancellation_run',
              targetId: run.cancellation_id,
              flowStateBefore: run.status,
              sagaStepBefore: run.status,
              flowStateAfter: run.status,
              sagaStepAfter: run.status,
              action: 'parked',
              reason,
              attempts: result.attempts,
              actorType,
              actorAccountId,
              correlationId,
            });
            items.push({
              targetType: 'trip_cancellation_run',
              targetId: run.cancellation_id,
              action: 'parked',
              flowStateBefore: run.status,
              flowStateAfter: run.status,
              reason,
            });
            parkedCount += 1;
          }
          continue;
        }

        await this.disruptionService.driveCancellationRun(
          run.cancellation_id,
          correlationId,
        );
        const afterProgress = await this.disruptionRepo.findProgress?.({
          cancellationId: run.cancellation_id,
        });
        const stateAfter = afterProgress?.status ?? run.status;
        const reason = `Resumed overdue OPS-2 trip cancellation run (${run.status})`;
        await this.recordAuditAndEvent({
          sweepRunId,
          targetType: 'trip_cancellation_run',
          targetId: run.cancellation_id,
          flowStateBefore: run.status,
          sagaStepBefore: run.status,
          flowStateAfter: stateAfter,
          sagaStepAfter: stateAfter,
          action: 'resumed',
          reason,
          attempts: attempts + 1,
          actorType,
          actorAccountId,
          correlationId,
        });
        items.push({
          targetType: 'trip_cancellation_run',
          targetId: run.cancellation_id,
          action: 'resumed',
          flowStateBefore: run.status,
          flowStateAfter: stateAfter,
          reason,
        });
        resumedCount += 1;
      } catch (error: unknown) {
        const message = errorMessageOf(error);
        const result = await this.disruptionRepo.recordSweepFailureAndMaybePark(
          run.cancellation_id,
          OPS2_MAX_SWEEP_ATTEMPTS,
          message,
        );
        if (result?.parked) {
          await this.recordAuditAndEvent({
            sweepRunId,
            targetType: 'trip_cancellation_run',
            targetId: run.cancellation_id,
            flowStateBefore: run.status,
            sagaStepBefore: run.status,
            flowStateAfter: run.status,
            sagaStepAfter: run.status,
            action: 'parked',
            reason: message,
            attempts: result.attempts,
            actorType,
            actorAccountId,
            correlationId,
          });
          items.push({
            targetType: 'trip_cancellation_run',
            targetId: run.cancellation_id,
            action: 'parked',
            flowStateBefore: run.status,
            flowStateAfter: run.status,
            reason: message,
          });
          parkedCount += 1;
        }
      }
    }

    return {
      sweepRunId,
      resumedCount,
      compensatedCount,
      parkedCount,
      items,
    };
  }

  private async sweepBookingRow(
    row: OverdueBookingFlowRow,
    sweepRunId: string,
    actorType: 'job' | 'operator',
    actorAccountId: string | null,
    correlationId: string,
  ): Promise<{ item: SagaSweepItem } | null> {
    const attempts = Math.max(
      row.sagaAttempts,
      row.resumeAttempts,
      row.compensationAttempts,
    );

    if (attempts >= MAX_SAGA_ATTEMPTS) {
      const reason =
        row.compensationLastError ||
        `Exceeded ${MAX_SAGA_ATTEMPTS} attempts while stuck in ${row.flowState}`;
      const parked = await this.repository.parkBookingDraft(row.id, reason);
      if (!parked) return null;
      await this.recordAuditAndEvent({
        sweepRunId,
        targetType: 'booking_draft',
        targetId: row.id,
        flowStateBefore: row.flowState,
        sagaStepBefore: row.sagaStep,
        flowStateAfter: row.flowState,
        sagaStepAfter: row.sagaStep,
        action: 'parked',
        reason,
        attempts,
        actorType,
        actorAccountId,
        correlationId,
      });
      return {
        item: {
          targetType: 'booking_draft',
          targetId: row.id,
          action: 'parked',
          flowStateBefore: row.flowState,
          flowStateAfter: row.flowState,
          reason,
        },
      };
    }

    if (
      row.paymentSucceededAt === null &&
      (row.flowState === 'expired' ||
        row.flowState === 'abandoned' ||
        row.flowState === 'failed' ||
        row.flowState === 'awaiting_payment')
    ) {
      try {
        if (row.flowState === 'awaiting_payment') {
          await this.repository.expireIfDue(row.id);
        }
        await this.flow.compensate(row.id);
        const after = await this.repository.findById(row.id);
        const reason = `Compensated overdue ${row.flowState} booking`;
        await this.recordAuditAndEvent({
          sweepRunId,
          targetType: 'booking_draft',
          targetId: row.id,
          flowStateBefore: row.flowState,
          sagaStepBefore: row.sagaStep,
          flowStateAfter: after?.flowState ?? row.flowState,
          sagaStepAfter: after?.sagaStep ?? null,
          action: 'compensated',
          reason,
          attempts: attempts + 1,
          actorType,
          actorAccountId,
          correlationId,
        });
        return {
          item: {
            targetType: 'booking_draft',
            targetId: row.id,
            action: 'compensated',
            flowStateBefore: row.flowState,
            flowStateAfter: after?.flowState ?? row.flowState,
            reason,
          },
        };
      } catch (error: unknown) {
        const message = errorMessageOf(error);
        if (attempts + 1 >= MAX_SAGA_ATTEMPTS) {
          const parked = await this.repository.parkBookingDraft(row.id, message);
          if (parked) {
            await this.recordAuditAndEvent({
              sweepRunId,
              targetType: 'booking_draft',
              targetId: row.id,
              flowStateBefore: row.flowState,
              sagaStepBefore: row.sagaStep,
              flowStateAfter: row.flowState,
              sagaStepAfter: row.sagaStep,
              action: 'parked',
              reason: message,
              attempts: attempts + 1,
              actorType,
              actorAccountId,
              correlationId,
            });
            return {
              item: {
                targetType: 'booking_draft',
                targetId: row.id,
                action: 'parked',
                flowStateBefore: row.flowState,
                flowStateAfter: row.flowState,
                reason: message,
              },
            };
          }
        }
        return null;
      }
    }

    try {
      if (row.flowState === 'payment_starting') {
        await this.flow.startPayment(row.id);
      } else if (
        row.flowState === 'confirming' ||
        row.flowState === 'refunding'
      ) {
        await this.confirmation.run(row.id);
      } else {
        await this.flow.advance(row.id);
      }
      const after = await this.repository.findById(row.id);
      const reason = `Resumed overdue booking from ${row.flowState}`;
      await this.recordAuditAndEvent({
        sweepRunId,
        targetType: 'booking_draft',
        targetId: row.id,
        flowStateBefore: row.flowState,
        sagaStepBefore: row.sagaStep,
        flowStateAfter: after?.flowState ?? row.flowState,
        sagaStepAfter: after?.sagaStep ?? row.sagaStep,
        action: 'resumed',
        reason,
        attempts: attempts + 1,
        actorType,
        actorAccountId,
        correlationId,
      });
      return {
        item: {
          targetType: 'booking_draft',
          targetId: row.id,
          action: 'resumed',
          flowStateBefore: row.flowState,
          flowStateAfter: after?.flowState ?? row.flowState,
          reason,
        },
      };
    } catch (error: unknown) {
      const message = errorMessageOf(error);
      if (attempts + 1 >= MAX_SAGA_ATTEMPTS) {
        const parked = await this.repository.parkBookingDraft(row.id, message);
        if (parked) {
          await this.recordAuditAndEvent({
            sweepRunId,
            targetType: 'booking_draft',
            targetId: row.id,
            flowStateBefore: row.flowState,
            sagaStepBefore: row.sagaStep,
            flowStateAfter: row.flowState,
            sagaStepAfter: row.sagaStep,
            action: 'parked',
            reason: message,
            attempts: attempts + 1,
            actorType,
            actorAccountId,
            correlationId,
          });
          return {
            item: {
              targetType: 'booking_draft',
              targetId: row.id,
              action: 'parked',
              flowStateBefore: row.flowState,
              flowStateAfter: row.flowState,
              reason: message,
            },
          };
        }
      }
      return null;
    }
  }

  private async recordAuditAndEvent(entry: {
    sweepRunId: string;
    targetType: 'booking_draft' | 'trip_cancellation_run';
    targetId: string;
    flowStateBefore: string;
    sagaStepBefore: string | null;
    flowStateAfter: string;
    sagaStepAfter: string | null;
    action: 'resumed' | 'compensated' | 'parked' | 'unparked';
    reason: string;
    attempts: number;
    actorType: 'job' | 'operator';
    actorAccountId: string | null;
    correlationId: string;
  }): Promise<void> {
    const occurredAt = new Date();
    const auditId = randomUUID();
    const event: BookingSagaSweptEvent = {
      id: randomUUID(),
      type: BOOKING_SAGA_SWEPT_EVENT_TYPE,
      version: BOOKING_SAGA_SWEPT_VERSION,
      producer: 'booking',
      occurredAt: occurredAt.toISOString(),
      correlationId: entry.correlationId,
      payload: {
        sweepRunId: entry.sweepRunId,
        targetType: entry.targetType,
        targetId: entry.targetId,
        action: entry.action,
        flowStateBefore: entry.flowStateBefore,
        flowStateAfter: entry.flowStateAfter,
        sagaStepBefore: entry.sagaStepBefore,
        sagaStepAfter: entry.sagaStepAfter,
        reason: entry.reason,
        attempts: entry.attempts,
        actorType: entry.actorType,
        actorAccountId: entry.actorAccountId,
        occurredAt: occurredAt.toISOString(),
      },
    };
    await this.unitOfWork.withTransaction(async (ctx) => {
      await this.repository.recordSweepAudit(ctx, {
        id: auditId,
        ...entry,
        occurredAt,
      });
      await this.outbox.append(ctx, event);
    });
  }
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
