import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import {
  ErrorCode,
  type GetTripCancellationProgressRequest,
  type GetTripCancellationProgressResponse,
  type TripCancellationNotifiedPayloadV1,
  type TripCancelledPayloadV1,
  type TripDelayedPayloadV1,
  type TripSeatsClosedPayloadV1,
} from '@app/contracts';

import { BookingFlowError } from '../booking-flow-error.js';
import { BookingFlowRepository } from '../repositories/booking-flow.repository.js';
import {
  buildBookingAffectedByDelay,
  buildTripCancellationBookingVoided,
  buildTripCancellationFinished,
  buildTripDelayCounted,
} from '../trip-disruption-events.factory.js';
import {
  TripDisruptionRepository,
  type TripCancellationRunRow,
} from '../repositories/trip-disruption.repository.js';
import { BookingFlowService } from './booking-flow.service.js';

@Injectable()
export class TripDisruptionService {
  private readonly logger = new Logger(TripDisruptionService.name);

  constructor(
    private readonly repository: TripDisruptionRepository,
    private readonly flowRepository: BookingFlowRepository,
    private readonly bookingFlow: BookingFlowService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
  ) {}

  async handleTripCancelled(
    payload: TripCancelledPayloadV1,
    correlationId: string,
  ): Promise<void> {
    let run!: TripCancellationRunRow;
    let failedPrePaymentIds: string[] = [];

    await this.unitOfWork.withTransaction(async (ctx) => {
      const recorded = await this.repository.recordTripCancelled(ctx, payload);
      run = recorded.run;
      const aborted = await this.flowRepository.abortDraftsForCancelledTrip(
        ctx,
        payload.tripId,
      );
      failedPrePaymentIds = aborted.failedPrePaymentIds;
    });

    for (const draftId of failedPrePaymentIds) {
      void this.bookingFlow.compensate(draftId).catch((error: unknown) => {
        this.logger.warn(
          `Compensation kick for cancelled-trip draft ${draftId} deferred: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }

    if (run.status === 'discovering' || run.status === 'voiding') {
      await this.driveCancellationRun(run.cancellation_id, correlationId);
    }
  }

  async driveCancellationRun(
    cancellationId: string,
    correlationId = cancellationId,
  ): Promise<void> {
    // 1. Discovery step if still 'discovering'
    let current = await this.unitOfWork.withTransaction(async (ctx) => {
      const existing = await this.repository.findProgress({ cancellationId });
      if (!existing) return null;
      if (existing.status === 'discovering') {
        const discovered = await this.repository.discoverTargets(
          ctx,
          cancellationId,
          existing.tripId,
        );
        if (discovered.justFinished) {
          await this.appendFinishedEvent(ctx, discovered.run, correlationId);
        }
        return discovered.run;
      }
      return null;
    });

    // 2. Chunked voiding until no active tickets remain
    while (!current || current.status === 'voiding') {
      const step = await this.unitOfWork.withTransaction(async (ctx) => {
        const progress = await this.repository.findProgress({ cancellationId });
        if (!progress || progress.status !== 'voiding') {
          return { done: true as const };
        }
        const chunk = await this.repository.processNextVoidChunk(
          ctx,
          cancellationId,
        );
        const now = new Date();
        for (const bookingVoided of chunk.voidedPayloads) {
          await this.outbox.append(
            ctx,
            buildTripCancellationBookingVoided({
              eventId: randomUUID(),
              correlationId,
              occurredAt: now,
              payload: bookingVoided,
            }),
          );
        }
        if (chunk.justFinished) {
          await this.appendFinishedEvent(ctx, chunk.run, correlationId);
        }
        return {
          done: !chunk.moreRemaining || chunk.run.status !== 'voiding',
          run: chunk.run,
        };
      });

      if (step.done) break;
      current = step.run;
    }
  }

  async onTicketRefundSettled(
    cancellationId: string,
    correlationId: string,
  ): Promise<void> {
    await this.unitOfWork.withTransaction(async (ctx) => {
      const synced = await this.repository.syncRefundProgress(
        ctx,
        cancellationId,
      );
      if (synced?.justFinished) {
        await this.appendFinishedEvent(ctx, synced.run, correlationId);
      }
    });
  }

  async handleSeatsClosed(payload: TripSeatsClosedPayloadV1): Promise<void> {
    await this.unitOfWork.withTransaction(async (ctx) => {
      await this.repository.recordSeatsClosed(ctx, payload);
    });
  }

  async handleNotificationSent(
    payload: TripCancellationNotifiedPayloadV1,
  ): Promise<void> {
    await this.unitOfWork.withTransaction(async (ctx) => {
      await this.repository.recordNotificationSent(ctx, payload);
    });
  }

  async handleTripDelayed(
    payload: TripDelayedPayloadV1,
    correlationId: string,
  ): Promise<void> {
    await this.unitOfWork.withTransaction(async (ctx) => {
      const result = await this.repository.applyTripDelay(ctx, payload);
      if (result.alreadyApplied) return;

      const occurredAt = new Date();
      for (const affectedBooking of result.affectedBookings) {
        await this.outbox.append(
          ctx,
          buildBookingAffectedByDelay({
            eventId: randomUUID(),
            correlationId,
            occurredAt,
            payload: affectedBooking,
          }),
        );
      }

      await this.outbox.append(
        ctx,
        buildTripDelayCounted({
          eventId: randomUUID(),
          correlationId,
          occurredAt,
          payload: {
            auditId: payload.auditId,
            tripId: payload.tripId,
            delaySequence: payload.delaySequence,
            ticketsAffected: result.ticketsAffected,
          },
        }),
      );
    });
  }

  async getCancellationProgress(
    request: GetTripCancellationProgressRequest,
  ): Promise<GetTripCancellationProgressResponse> {
    if (!request.tripId && !request.cancellationId) {
      throw new BookingFlowError(ErrorCode.VALIDATION_ERROR);
    }
    const progress = await this.repository.findProgress({
      tripId: request.tripId || undefined,
      cancellationId: request.cancellationId || undefined,
    });
    if (!progress) {
      throw new BookingFlowError(ErrorCode.RESOURCE_NOT_FOUND);
    }
    return { progress };
  }

  private async appendFinishedEvent(
    ctx: Parameters<OutboxPort['append']>[0],
    run: TripCancellationRunRow,
    correlationId: string,
  ): Promise<void> {
    await this.outbox.append(
      ctx,
      buildTripCancellationFinished({
        eventId: randomUUID(),
        correlationId,
        occurredAt: new Date(),
        payload: {
          cancellationId: run.cancellation_id,
          auditId: run.audit_id,
          tripId: run.trip_id,
          totalTickets: Number(run.total_tickets ?? run.voided_tickets ?? 0),
          totalBookings: Number(run.total_bookings ?? run.total_affected_bookings ?? 0),
          voidedTickets: Number(run.voided_tickets),
          refundedCount: Number(run.refunded_count),
          failedCount: Number(run.failed_count),
          finishedAt: (run.finished_at ?? new Date()).toISOString(),
        },
      }),
    );
  }
}
