import {
  BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
  BOOKING_AFFECTED_BY_DELAY_VERSION,
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
  TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
  TRIP_CANCELLATION_FINISHED_VERSION,
  TRIP_DELAY_COUNTED_EVENT_TYPE,
  TRIP_DELAY_COUNTED_VERSION,
  type BookingAffectedByDelayEvent,
  type BookingAffectedByDelayPayloadV1,
  type TripCancellationBookingVoidedEvent,
  type TripCancellationBookingVoidedPayloadV1,
  type TripCancellationFinishedEvent,
  type TripCancellationFinishedPayloadV1,
  type TripDelayCountedEvent,
  type TripDelayCountedPayloadV1,
} from '@app/contracts';

interface BuildProps<TPayload> {
  eventId: string;
  correlationId: string;
  occurredAt: Date;
  payload: TPayload;
}

export function buildTripCancellationBookingVoided(
  props: BuildProps<TripCancellationBookingVoidedPayloadV1>,
): TripCancellationBookingVoidedEvent {
  return {
    id: props.eventId,
    type: TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
    version: TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'booking',
    payload: props.payload,
  };
}

export function buildBookingAffectedByDelay(
  props: BuildProps<BookingAffectedByDelayPayloadV1>,
): BookingAffectedByDelayEvent {
  return {
    id: props.eventId,
    type: BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
    version: BOOKING_AFFECTED_BY_DELAY_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'booking',
    payload: props.payload,
  };
}

export function buildTripDelayCounted(
  props: BuildProps<TripDelayCountedPayloadV1>,
): TripDelayCountedEvent {
  return {
    id: props.eventId,
    type: TRIP_DELAY_COUNTED_EVENT_TYPE,
    version: TRIP_DELAY_COUNTED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'booking',
    payload: props.payload,
  };
}

export function buildTripCancellationFinished(
  props: BuildProps<TripCancellationFinishedPayloadV1>,
): TripCancellationFinishedEvent {
  return {
    id: props.eventId,
    type: TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
    version: TRIP_CANCELLATION_FINISHED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'booking',
    payload: props.payload,
  };
}

