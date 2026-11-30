import { Injectable } from '@nestjs/common';
import {
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  type EventEnvelope,
  type TripCancellationBookingVoidedPayloadV1,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';
import { PermanentEventError } from '@app/messaging/event-errors.js';

import { RefundService } from '../services/refund.service.js';

@Injectable()
export class TripCancellationRefundConsumer implements EventHandlerPort {
  constructor(private readonly refunds: RefundService) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    if (envelope.type !== TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE) {
      return { status: 'skipped', skipReason: 'unknown_type' };
    }
    const payload = envelope.payload as Partial<TripCancellationBookingVoidedPayloadV1>;
    if (
      !payload ||
      typeof payload.bookingReference !== 'string' ||
      !Array.isArray(payload.tickets)
    ) {
      throw new PermanentEventError(
        'Malformed trip cancellation booking voided payload',
        'invalid-payload',
      );
    }

    const result = await this.refunds.intakeTripCancellationBookingVoided(
      payload as TripCancellationBookingVoidedPayloadV1,
      envelope.correlationId ?? envelope.id,
    );
    if (result === 'skipped') {
      return { status: 'skipped', skipReason: 'unknown_charge' };
    }
    return { status: 'handled' };
  }
}

