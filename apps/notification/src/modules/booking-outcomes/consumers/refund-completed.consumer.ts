import { Injectable, Logger } from '@nestjs/common';
import { maskEmail } from '@app/common/logging/pii-redactor.js';
import type { EventEnvelope } from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';

import { NotificationRecipientService } from '../notification-recipient.service.js';
import { NodemailerEmailSender } from '../../verification-emails/email-sender.js';
import { parseRefundCompletedEvent } from '../booking-outcomes.parser.js';
import { renderRefundCompletedEmail } from '../booking-outcome.template.js';

/**
 * Stripe confirmed a ticket refund; tell the traveller without promising when
 * their bank will show the money. Booking-scope refunds already produce
 * `booking.refunded`, whose own email covers them.
 */
@Injectable()
export class RefundCompletedConsumer implements EventHandlerPort {
  private readonly logger = new Logger(RefundCompletedConsumer.name);

  constructor(
    private readonly recipients: NotificationRecipientService,
    private readonly emails: NodemailerEmailSender,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    const payload = parseRefundCompletedEvent(envelope);
    if (payload.scope !== 'ticket') {
      return {
        status: 'skipped',
        skipReason: 'booking_scope_handled_by_booking_refunded',
      };
    }
    if (payload.source === 'trip_cancellation') {
      return {
        status: 'skipped',
        skipReason: 'handled_by_trip_cancellation_notification',
      };
    }

    const recipient = await this.recipients.recipientFor(payload.accountId);
    const content = renderRefundCompletedEmail(payload, recipient.language);
    await this.emails.send({
      to: recipient.email,
      subject: content.subject,
      text: content.text,
      html: content.html,
    });

    this.logger.log(
      `Refund-completed email sent to ${maskEmail(recipient.email)} for booking ${payload.bookingReference} (event ${envelope.id})`,
    );
    return { status: 'handled' };
  }
}
