import { describe, expect, it, vi } from 'vitest';
import {
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
} from '@app/contracts';

import { TripCancellationRefundConsumer } from './trip-cancellation-refund.consumer.js';

describe('TripCancellationRefundConsumer', () => {
  it('delegates booking voided payload to RefundService.intakeTripCancellationBookingVoided', async () => {
    const refunds = {
      intakeTripCancellationBookingVoided: vi.fn().mockResolvedValue('handled'),
    };
    const consumer = new TripCancellationRefundConsumer(refunds as never);

    const result = await consumer.handle({
      id: 'evt-1',
      type: TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
      version: TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
      occurredAt: '2026-10-27T08:00:00Z',
      correlationId: 'corr-1',
      producer: 'booking',
      payload: {
        cancellationId: 'c-1',
        tripId: 't-1',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        bookingReference: 'b-1',
        bookingCode: 'ABC123',
        accountId: 'acc-1',
        paymentReference: 'ch-1',
        reason: 'track maintenance',
        isRoundTrip: false,
        otherLegValid: false,
        tickets: [
          {
            ticketId: 'tkt-1',
            ticketNumber: 'TKT-1',
            passengerName: 'Sara',
            boardingStation: { en: 'Cairo', ar: 'القاهرة' },
            alightingStation: { en: 'Alex', ar: 'الإسكندرية' },
            scheduledDeparture: {
              localDate: '2026-10-27',
              localTime: '08:00',
              utcOffset: '+02:00',
              iso: '2026-10-27T08:00:00+02:00',
              timeZone: 'Africa/Cairo',
            },
            farePiastres: 6550,
            feeSharePiastres: 459,
            refundPiastres: 7009,
          },
        ],
        totalRefundPiastres: 7009,
      },
    });

    expect(result).toEqual({ status: 'handled' });
    expect(refunds.intakeTripCancellationBookingVoided).toHaveBeenCalledTimes(1);
  });
});

