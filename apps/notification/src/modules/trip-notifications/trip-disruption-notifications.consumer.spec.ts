import { describe, expect, it, vi } from 'vitest';
import {
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_CANCELLED_VERSION,
  type EventEnvelope,
  type TripCancelledPayloadV1,
} from '@app/contracts';
import { PermanentEventError } from '@app/messaging/event-errors.js';
import {
  NOTIFICATION_DISRUPTION_QUEUES,
  TripDisruptionNotificationsConsumer,
  createTripDisruptionNotificationSubscriptions,
} from './trip-disruption-notifications.consumer.js';

describe('TripDisruptionNotificationsConsumer (cancelled trip replay guard)', () => {
  it('registers catalog.trip.cancelled subscription on durable queue', () => {
    const consumer = new TripDisruptionNotificationsConsumer({} as never);
    const subscriptions = createTripDisruptionNotificationSubscriptions(consumer);

    expect(subscriptions).toContainEqual({
      eventType: TRIP_CANCELLED_EVENT_TYPE,
      version: TRIP_CANCELLED_VERSION,
      queueName: NOTIFICATION_DISRUPTION_QUEUES[TRIP_CANCELLED_EVENT_TYPE],
      handler: consumer,
      retryIndefinitely: true,
    });
  });

  it('records trip cancellation when catalog.trip.cancelled arrives', async () => {
    const service = {
      handleTripCancelled: vi.fn().mockResolvedValue(undefined),
    };
    const consumer = new TripDisruptionNotificationsConsumer(service as never);
    const payload: TripCancelledPayloadV1 = {
      cancellationId: 'cancel-1',
      auditId: 'audit-1',
      tripId: 'trip-99',
      trainId: 'train-1',
      trainNumber: 905,
      serviceDate: '2099-05-01',
      reason: 'Track maintenance',
      cancelledAt: '2099-04-30T10:00:00.000Z',
      orderedPairs: [],
    };
    const envelope: EventEnvelope<string, TripCancelledPayloadV1> = {
      id: 'evt-cancel-1',
      type: TRIP_CANCELLED_EVENT_TYPE,
      version: TRIP_CANCELLED_VERSION,
      producer: 'catalog',
      occurredAt: '2099-04-30T10:00:00.000Z',
      correlationId: 'corr-cancel-1',
      payload,
    };

    const result = await consumer.handle(envelope);

    expect(result).toEqual({ status: 'handled' });
    expect(service.handleTripCancelled).toHaveBeenCalledWith(payload);
  });

  it('throws PermanentEventError on malformed catalog.trip.cancelled payload', async () => {
    const service = {
      handleTripCancelled: vi.fn(),
    };
    const consumer = new TripDisruptionNotificationsConsumer(service as never);
    const envelope: EventEnvelope = {
      id: 'evt-cancel-bad',
      type: TRIP_CANCELLED_EVENT_TYPE,
      version: TRIP_CANCELLED_VERSION,
      producer: 'catalog',
      occurredAt: '2099-04-30T10:00:00.000Z',
      correlationId: 'corr-cancel-bad',
      payload: { tripId: 123 },
    };

    await expect(consumer.handle(envelope)).rejects.toThrow(PermanentEventError);
    expect(service.handleTripCancelled).not.toHaveBeenCalled();
  });
});
