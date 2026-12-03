import {
  TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
  TRIP_CANCELLATION_NOTIFIED_VERSION,
  type TripCancellationNotifiedEvent,
  type TripCancellationNotifiedPayloadV1,
} from '@app/contracts';

interface BuildProps<TPayload> {
  eventId: string;
  correlationId: string;
  occurredAt: Date;
  payload: TPayload;
}

export function buildTripCancellationNotified(
  props: BuildProps<TripCancellationNotifiedPayloadV1>,
): TripCancellationNotifiedEvent {
  return {
    id: props.eventId,
    type: TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
    version: TRIP_CANCELLATION_NOTIFIED_VERSION,
    occurredAt: props.occurredAt.toISOString(),
    correlationId: props.correlationId,
    producer: 'notification',
    payload: props.payload,
  };
}

