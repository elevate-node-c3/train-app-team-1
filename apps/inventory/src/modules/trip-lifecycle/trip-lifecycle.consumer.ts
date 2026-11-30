import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  EventEnvelope,
  TripCancelledPayloadV1,
  TripDelayedPayloadV1,
  TripPublishedPayloadV1,
  TripWithdrawnPayloadV1,
} from '@app/contracts';
import {
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_DELAYED_EVENT_TYPE,
  TRIP_PUBLISHED_EVENT_TYPE,
  TRIP_WITHDRAWN_EVENT_TYPE,
} from '@app/contracts';
import {
  OUTBOX,
  PermanentEventError,
  type EventHandlerPort,
  type EventHandlingResult,
  type OutboxPort,
} from '@app/messaging';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type {
  TransactionContext,
  UnitOfWorkPort,
} from '@app/common/persistence/unit-of-work.port.js';

import {
  AvailabilityPublisher,
  WHOLE_TRIP,
} from '../seats/services/availability-publisher.service.js';
import {
  buildTripCancelledHoldReleased,
  buildTripPublicationRefused,
  buildTripSeatsClosed,
  buildTripSeatsCreated,
} from '../seats/inventory-events.factory.js';
import { verdictFor } from '../seats/publication-validation.js';
import { seatPlanFrom } from '../seats/seat-plan.js';
import type { SeatPlan } from '../seats/seat-plan.js';
import { SeatPlanRepository } from '../seats/repositories/seat-plan.repository.js';
import type { ApplyOutcome } from '../seats/repositories/seat-plan.repository.js';

/** Turns `catalog.trip.published` into committed seats; closes withdrawn trips. */
@Injectable()
export class TripLifecycleConsumer implements EventHandlerPort {
  private readonly logger = new Logger(TripLifecycleConsumer.name);

  constructor(
    private readonly repository: SeatPlanRepository,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
    private readonly availability: AvailabilityPublisher,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    switch (envelope.type) {
      case TRIP_PUBLISHED_EVENT_TYPE:
        return this.handlePublished(
          envelope as EventEnvelope<string, TripPublishedPayloadV1>,
        );
      case TRIP_WITHDRAWN_EVENT_TYPE:
        return this.handleWithdrawn(
          envelope as EventEnvelope<string, TripWithdrawnPayloadV1>,
        );
      case TRIP_CANCELLED_EVENT_TYPE:
        return this.handleCancelled(
          envelope as EventEnvelope<string, TripCancelledPayloadV1>,
        );
      case TRIP_DELAYED_EVENT_TYPE:
        return this.handleDelayed(
          envelope as EventEnvelope<string, TripDelayedPayloadV1>,
        );
      default:
        return { status: 'skipped', skipReason: 'unrecognized_event_type' };
    }
  }

  private async handlePublished(
    envelope: EventEnvelope<string, TripPublishedPayloadV1>,
  ): Promise<EventHandlingResult> {
    const payload = envelope.payload;

    // Check usability before opening any transaction (spec §6.4): an
    // incomplete publication must never start one, and a malformed one
    // dead-letters without ever touching the database.
    const verdict = verdictFor(payload);
    if (verdict.kind === 'incomplete') {
      // Catalog may still be mid-generation; the platform retries with backoff.
      throw new Error(`Trip publication incomplete: ${verdict.reason}`);
    }
    if (verdict.kind === 'malformed') {
      // Retrying cannot help broken data; dead-letter immediately.
      throw new PermanentEventError(
        `Trip publication malformed: ${verdict.reason}`,
        'invalid-payload',
      );
    }

    const plan = seatPlanFrom(payload);

    if (plan.capacityMismatch !== null) {
      // The layout is the truth; refusing over a cosmetic summary field
      // would stop a whole day's trips going on sale (spec §6.10).
      this.logger.warn(
        `Trip ${plan.tripId} capacity mismatch: catalog reported ${plan.capacityMismatch}`,
      );
    }

    const outcome = await this.unitOfWork.withTransaction((ctx) =>
      this.applyAndPublish(ctx, plan, envelope.correlationId),
    );

    if (outcome.kind === 'created') {
      return { status: 'handled' };
    }
    if (outcome.kind === 'skipped') {
      return { status: 'skipped', skipReason: outcome.reason };
    }

    // A refusal cannot be published from the transaction that rolled it back
    // out of existence, so commit it separately before dead-lettering. The
    // two commits are not atomic (spec §6.5): a crash between them loses the
    // dead-lettering but keeps the refusal event, which is the safer loss.
    const reason =
      outcome.reason === 'hold-promise-changed'
        ? 'an active hold expiry or travel class would change'
        : outcome.reason === 'stops-changed'
          ? 'stops changed while seats are occupied'
          : 'occupied seats would be dropped by the new layout';

    await this.unitOfWork.withTransaction((ctx) =>
      this.outbox.append(
        ctx,
        buildTripPublicationRefused({
          eventId: randomUUID(),
          correlationId: envelope.correlationId,
          occurredAt: new Date(),
          payload: {
            tripId: plan.tripId,
            timetableVersion: plan.timetableVersion,
            reason,
            occupiedSeatNumbers: outcome.occupiedSeatNumbers,
            occupiedStationIds: outcome.occupiedStationIds,
          },
        }),
      ),
    );

    throw new PermanentEventError(
      `Trip publication refused: ${reason}`,
      'invalid-payload',
    );
  }

  private async applyAndPublish(
    ctx: TransactionContext,
    plan: SeatPlan,
    correlationId: string,
  ): Promise<ApplyOutcome> {
    const outcome = await this.repository.apply(ctx, plan);
    if (outcome.kind === 'created') {
      await this.outbox.append(
        ctx,
        buildTripSeatsCreated({
          eventId: randomUUID(),
          correlationId,
          occurredAt: new Date(),
          payload: {
            tripId: plan.tripId,
            serviceDate: plan.serviceDate,
            timetableVersion: plan.timetableVersion,
            seatCountByClass: Object.entries(outcome.seatCountByClass).map(
              ([travelClassId, seatCount]) => ({ travelClassId, seatCount }),
            ),
          },
        }),
      );

      // A republication can change the seat picture under counts catalog has
      // already cached, and nothing else invalidates them: hold events advance
      // catalog's per-trip generation, publication does not. Publish the new
      // counts in the same transaction that applied the plan.
      await this.availability.publishChange(
        ctx,
        plan.tripId,
        WHOLE_TRIP,
        correlationId,
      );
    }
    return outcome;
  }

  private async handleWithdrawn(
    envelope: EventEnvelope<string, TripWithdrawnPayloadV1>,
  ): Promise<EventHandlingResult> {
    // Touches no occupation: existing holds and sold tickets survive for the
    // refund flow.
    await this.unitOfWork.withTransaction((ctx) =>
      this.repository.close(ctx, envelope.payload.tripId),
    );
    return { status: 'handled' };
  }

  private async handleCancelled(
    envelope: EventEnvelope<string, TripCancelledPayloadV1>,
  ): Promise<EventHandlingResult> {
    const now = new Date();
    await this.unitOfWork.withTransaction(async (ctx) => {
      const { closed, releasedHolds } =
        await this.repository.cancelTripAndReleaseHolds(
          ctx,
          envelope.payload.tripId,
          now,
        );
      if (!closed) {
        this.logger.warn(
          `Cancelled trip ${envelope.payload.tripId} not yet in inventory; seats already non-sellable`,
        );
      }

      for (const holdPayload of releasedHolds) {
        await this.outbox.append(
          ctx,
          buildTripCancelledHoldReleased({
            eventId: randomUUID(),
            correlationId: envelope.correlationId,
            occurredAt: now,
            payload: holdPayload,
          }),
        );
      }

      await this.outbox.append(
        ctx,
        buildTripSeatsClosed({
          eventId: randomUUID(),
          correlationId: envelope.correlationId,
          occurredAt: now,
          payload: {
            tripId: envelope.payload.tripId,
            cancellationId: envelope.payload.cancellationId,
            closedAt: now.toISOString(),
          },
        }),
      );

      if (closed) {
        await this.availability.publishChange(
          ctx,
          envelope.payload.tripId,
          WHOLE_TRIP,
          envelope.correlationId,
          now,
        );
      }
    });
    return { status: 'handled' };
  }

  private async handleDelayed(
    envelope: EventEnvelope<string, TripDelayedPayloadV1>,
  ): Promise<EventHandlingResult> {
    await this.unitOfWork.withTransaction((ctx) =>
      this.repository.applyDelay(ctx, {
        tripId: envelope.payload.tripId,
        delaySequence: envelope.payload.delaySequence,
        fromPosition: envelope.payload.fromPosition,
        deltaMinutes: envelope.payload.deltaMinutes,
      }),
    );
    return { status: 'handled' };
  }
}
