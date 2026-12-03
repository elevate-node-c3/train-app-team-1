import { Injectable } from '@nestjs/common';
import { ErrorCode, type EventEnvelope } from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';
import { PaymentError } from '../payment-error.js';
import { PaymentChargeRepository } from '../repositories/payment-charge.repository.js';
import { RefundService } from '../services/refund.service.js';
import { parseTicketCancelledEvent } from './ticket-cancelled.parser.js';

/** Refunds one ticket's booking-decided fare share; never calls booking/inventory. */
@Injectable()
export class TicketCancelledConsumer implements EventHandlerPort {
  constructor(
    private readonly charges: PaymentChargeRepository,
    private readonly refunds: RefundService,
  ) {}

  async handle(
    envelope: EventEnvelope,
    _attempt: number,
  ): Promise<EventHandlingResult> {
    const payload = parseTicketCancelledEvent(envelope);
    const charge = await this.charges.findByReference(
      payload.paymentReference,
      payload.bookingReference,
    );
    if (!charge) return { status: 'skipped', skipReason: 'unknown_charge' };
    // Only a captured charge can be refunded. A started/cancelled charge has
    // no money to return, and a fully refunded one has nothing left.
    if (charge.status !== 'succeeded') {
      return { status: 'skipped', skipReason: 'not_refundable' };
    }

    try {
      const result = await this.refunds.intakeTicketRefund(payload, envelope.correlationId ?? envelope.id);
      if (result === 'skipped') return { status: 'skipped', skipReason: 'unknown_charge' };
      return { status: 'handled' };
    } catch (error: unknown) {
      if (
        error instanceof PaymentError &&
        error.code === ErrorCode.RESOURCE_NOT_FOUND
      ) {
        return { status: 'skipped', skipReason: 'unknown_charge' };
      }
      throw error;
    }
  }
}