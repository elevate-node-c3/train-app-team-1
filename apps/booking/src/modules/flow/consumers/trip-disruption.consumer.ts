import { Injectable } from '@nestjs/common';
import {
  TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
  TRIP_CANCELLATION_NOTIFIED_VERSION,
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_CANCELLED_VERSION,
  TRIP_DELAYED_EVENT_TYPE,
  TRIP_DELAYED_VERSION,
  TRIP_SEATS_CLOSED_EVENT_TYPE,
  TRIP_SEATS_CLOSED_VERSION,
  type EventEnvelope,
  type TripCancellationNotifiedPayloadV1,
  type TripCancelledPayloadV1,
  type TripDelayedPayloadV1,
  type TripSeatsClosedPayloadV1,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
  EventSubscription,
} from '@app/messaging';
import { PermanentEventError } from '@app/messaging/event-errors.js';

import { TripDisruptionService } from '../services/trip-disruption.service.js';

export const BOOKING_DISRUPTION_QUEUES = {
  [TRIP_CANCELLED_EVENT_TYPE]: 'booking.catalog.trip.cancelled',
  [TRIP_DELAYED_EVENT_TYPE]: 'booking.catalog.trip.delayed',
  [TRIP_SEATS_CLOSED_EVENT_TYPE]: 'booking.inventory.trip.seats-closed',
  [TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE]:
    'booking.notification.trip-cancellation.notified',
} as const;

export function createBookingDisruptionSubscriptions(
  handler: EventHandlerPort,
): EventSubscription[] {
  return [
    {
      eventType: TRIP_CANCELLED_EVENT_TYPE,
      queueName: BOOKING_DISRUPTION_QUEUES[TRIP_CANCELLED_EVENT_TYPE],
      version: TRIP_CANCELLED_VERSION,
      handler,
      retryIndefinitely: true,
    },
    {
      eventType: TRIP_DELAYED_EVENT_TYPE,
      queueName: BOOKING_DISRUPTION_QUEUES[TRIP_DELAYED_EVENT_TYPE],
      version: TRIP_DELAYED_VERSION,
      handler,
      retryIndefinitely: true,
    },
    {
      eventType: TRIP_SEATS_CLOSED_EVENT_TYPE,
      queueName: BOOKING_DISRUPTION_QUEUES[TRIP_SEATS_CLOSED_EVENT_TYPE],
      version: TRIP_SEATS_CLOSED_VERSION,
      handler,
      retryIndefinitely: true,
    },
    {
      eventType: TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
      queueName:
        BOOKING_DISRUPTION_QUEUES[TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE],
      version: TRIP_CANCELLATION_NOTIFIED_VERSION,
      handler,
      retryIndefinitely: true,
    },
  ];
}

@Injectable()
export class TripDisruptionConsumer implements EventHandlerPort {
  constructor(private readonly service: TripDisruptionService) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    if (envelope.type === TRIP_CANCELLED_EVENT_TYPE) {
      const payload = asRecord(envelope.payload);
      if (
        typeof payload.tripId !== 'string' ||
        typeof payload.cancellationId !== 'string'
      ) {
        throw new PermanentEventError(
          'Malformed trip cancelled event payload',
          'invalid-payload',
        );
      }
      await this.service.handleTripCancelled(
        envelope.payload as TripCancelledPayloadV1,
        envelope.correlationId,
      );
      return { status: 'handled' };
    }

    if (envelope.type === TRIP_DELAYED_EVENT_TYPE) {
      const payload = asRecord(envelope.payload);
      if (
        typeof payload.tripId !== 'string' ||
        typeof payload.delaySequence !== 'number'
      ) {
        throw new PermanentEventError(
          'Malformed trip delayed event payload',
          'invalid-payload',
        );
      }
      await this.service.handleTripDelayed(
        envelope.payload as TripDelayedPayloadV1,
        envelope.correlationId,
      );
      return { status: 'handled' };
    }

    if (envelope.type === TRIP_SEATS_CLOSED_EVENT_TYPE) {
      const payload = asRecord(envelope.payload);
      if (
        typeof payload.tripId !== 'string' ||
        typeof payload.cancellationId !== 'string'
      ) {
        throw new PermanentEventError(
          'Malformed trip seats closed event payload',
          'invalid-payload',
        );
      }
      await this.service.handleSeatsClosed(
        envelope.payload as TripSeatsClosedPayloadV1,
      );
      return { status: 'handled' };
    }

    if (envelope.type === TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE) {
      const payload = asRecord(envelope.payload);
      if (
        typeof payload.cancellationId !== 'string' ||
        typeof payload.bookingReference !== 'string'
      ) {
        throw new PermanentEventError(
          'Malformed trip cancellation notified payload',
          'invalid-payload',
        );
      }
      await this.service.handleNotificationSent(
        envelope.payload as TripCancellationNotifiedPayloadV1,
      );
      return { status: 'handled' };
    }

    return { status: 'skipped', skipReason: 'unknown_type' };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PermanentEventError(
      'Event payload must be an object',
      'invalid-payload',
    );
  }
  return value as Record<string, unknown>;
}
