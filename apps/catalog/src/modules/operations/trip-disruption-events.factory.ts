import {
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_CANCELLED_VERSION,
  TRIP_DELAYED_EVENT_TYPE,
  TRIP_DELAYED_VERSION,
  type TripCancelledEvent,
  type TripCancelledPayloadV1,
  type TripDelayedEvent,
  type TripDelayedPayloadV1,
} from '@app/contracts';

export function buildTripCancelled(props: {
  eventId: string;
  correlationId: string;
  occurredAt: Date;
  payload: TripCancelledPayloadV1;
}): TripCancelledEvent {
  return {
    id: props.eventId,
    type: TRIP_CANCELLED_EVENT_TYPE,
    version: TRIP_CANCELLED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'catalog',
    payload: props.payload,
  };
}

export function buildTripDelayed(props: {
  eventId: string;
  correlationId: string;
  occurredAt: Date;
  payload: TripDelayedPayloadV1;
}): TripDelayedEvent {
  return {
    id: props.eventId,
    type: TRIP_DELAYED_EVENT_TYPE,
    version: TRIP_DELAYED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'catalog',
    payload: props.payload,
  };
}

