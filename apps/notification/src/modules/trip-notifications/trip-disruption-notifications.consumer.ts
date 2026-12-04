import { Injectable } from '@nestjs/common';
import {
  BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
  BOOKING_AFFECTED_BY_DELAY_VERSION,
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_CANCELLED_VERSION,
  TRIP_DELAYED_EVENT_TYPE,
  TRIP_DELAYED_VERSION,
  type BookingAffectedByDelayPayloadV1,
  type EventEnvelope,
  type TripCancellationBookingVoidedPayloadV1,
  type TripCancelledPayloadV1,
  type TripDelayedPayloadV1,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
  EventSubscription,
} from '@app/messaging';
import { PermanentEventError } from '@app/messaging/event-errors.js';

import { TripDisruptionNotificationsService } from './services/trip-disruption-notifications.service.js';

export const NOTIFICATION_DISRUPTION_QUEUES = {
  [TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE]:
    'notification.booking.trip-cancellation.booking-voided',
  [BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE]:
    'notification.booking.trip-affected-by-delay',
  [TRIP_CANCELLED_EVENT_TYPE]: 'notification.catalog.trip.cancelled',
  [TRIP_DELAYED_EVENT_TYPE]: 'notification.catalog.trip.delayed',
} as const;

export function createTripDisruptionNotificationSubscriptions(
  handler: EventHandlerPort,
): EventSubscription[] {
  return [
    {
      eventType: TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
      version: TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
      queueName:
        NOTIFICATION_DISRUPTION_QUEUES[
          TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE
        ],
      handler,
      retryIndefinitely: true,
    },
    {
      eventType: BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
      version: BOOKING_AFFECTED_BY_DELAY_VERSION,
      queueName:
        NOTIFICATION_DISRUPTION_QUEUES[BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE],
      handler,
      retryIndefinitely: true,
    },
    {
      eventType: TRIP_DELAYED_EVENT_TYPE,
      version: TRIP_DELAYED_VERSION,
      queueName: NOTIFICATION_DISRUPTION_QUEUES[TRIP_DELAYED_EVENT_TYPE],
      handler,
      retryIndefinitely: true,
    },
    {
      eventType: TRIP_CANCELLED_EVENT_TYPE,
      version: TRIP_CANCELLED_VERSION,
      queueName: NOTIFICATION_DISRUPTION_QUEUES[TRIP_CANCELLED_EVENT_TYPE],
      handler,
      retryIndefinitely: true,
    },
  ];
}

@Injectable()
export class TripDisruptionNotificationsConsumer implements EventHandlerPort {
  constructor(private readonly service: TripDisruptionNotificationsService) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    if (envelope.type === TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE) {
      const payload = asObject(envelope.payload);
      if (
        typeof payload.cancellationId !== 'string' ||
        typeof payload.bookingReference !== 'string' ||
        typeof payload.accountId !== 'string' ||
        !Array.isArray(payload.tickets)
      ) {
        throw new PermanentEventError(
          'Malformed trip cancellation booking voided payload',
          'invalid-payload',
        );
      }
      await this.service.handleBookingVoided(
        envelope.payload as TripCancellationBookingVoidedPayloadV1,
        envelope.correlationId ?? envelope.id,
      );
      return { status: 'handled' };
    }

    if (envelope.type === BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE) {
      const payload = asObject(envelope.payload);
      if (
        typeof payload.tripId !== 'string' ||
        typeof payload.bookingReference !== 'string' ||
        typeof payload.accountId !== 'string' ||
        !Array.isArray(payload.tickets)
      ) {
        throw new PermanentEventError(
          'Malformed booking affected by delay payload',
          'invalid-payload',
        );
      }
      await this.service.handleBookingAffectedByDelay(
        envelope.payload as BookingAffectedByDelayPayloadV1,
      );
      return { status: 'handled' };
    }

    if (envelope.type === TRIP_DELAYED_EVENT_TYPE) {
      const payload = asObject(envelope.payload);
      if (
        typeof payload.tripId !== 'string' ||
        !Array.isArray(payload.affectedStops)
      ) {
        throw new PermanentEventError(
          'Malformed trip delayed payload',
          'invalid-payload',
        );
      }
      await this.service.handleTripDelayed(
        envelope.payload as TripDelayedPayloadV1,
      );
      return { status: 'handled' };
    }

    if (envelope.type === TRIP_CANCELLED_EVENT_TYPE) {
      const payload = asObject(envelope.payload);
      if (
        typeof payload.tripId !== 'string' ||
        payload.tripId.length === 0 ||
        typeof payload.cancellationId !== 'string'
      ) {
        throw new PermanentEventError(
          'Malformed trip cancelled payload',
          'invalid-payload',
        );
      }
      await this.service.handleTripCancelled(
        envelope.payload as TripCancelledPayloadV1,
      );
      return { status: 'handled' };
    }

    return { status: 'skipped', skipReason: 'unknown_type' };
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PermanentEventError(
      'Event payload must be an object',
      'invalid-payload',
    );
  }
  return value as Record<string, unknown>;
}
