import { Injectable, Logger } from '@nestjs/common';
import {
  EVENT_TYPES,
  type EventEnvelope,
  type TripCancellationFinishedPayloadV1,
  type TripDelayCountedPayloadV1,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';

import { OperationsAuditRepository } from './repositories/operations-audit.repository.js';

export const CATALOG_TRIP_CANCELLATION_FINISHED_QUEUE =
  'catalog.booking.trip-cancellation-finished';
export const CATALOG_TRIP_DELAY_COUNTED_QUEUE =
  'catalog.booking.trip-delay-counted';

@Injectable()
export class TripDisruptionOutcomeConsumer implements EventHandlerPort {
  private readonly logger = new Logger(TripDisruptionOutcomeConsumer.name);

  constructor(private readonly audit: OperationsAuditRepository) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    switch (envelope.type) {
      case EVENT_TYPES.tripCancellationFinished: {
        const payload = envelope.payload as TripCancellationFinishedPayloadV1;
        await this.audit.recordOutcome(payload.auditId, payload.totalTickets);
        this.logger.log(
          `Recorded audit outcome for cancelled trip ${payload.tripId}: ${payload.totalTickets} tickets affected`,
        );
        return { status: 'handled' };
      }

      case EVENT_TYPES.tripDelayCounted: {
        const payload = envelope.payload as TripDelayCountedPayloadV1;
        await this.audit.recordOutcome(payload.auditId, payload.ticketsAffected);
        this.logger.log(
          `Recorded audit outcome for delayed trip ${payload.tripId} (seq ${payload.delaySequence}): ${payload.ticketsAffected} tickets affected`,
        );
        return { status: 'handled' };
      }

      default:
        return { status: 'skipped', skipReason: 'unrecognized_event_type' };
    }
  }
}

