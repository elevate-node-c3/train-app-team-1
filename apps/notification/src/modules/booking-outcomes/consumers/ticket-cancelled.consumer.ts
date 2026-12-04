import { Injectable, Logger } from '@nestjs/common';
import { maskEmail } from '@app/common/logging/pii-redactor.js';
import type { EventEnvelope } from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';

import { NotificationRecipientService } from '../notification-recipient.service.js';
import { NotificationInboxRepository } from '../../trip-notifications/notification-inbox.repository.js';
import { renderTicketCancelledInboxCopy } from '../../trip-notifications/booking-outcome-inbox.template.js';
import { BookingOutcomeNotificationsService } from '../../trip-notifications/services/booking-outcome-notifications.service.js';
import { NodemailerEmailSender } from '../../verification-emails/email-sender.js';
import { parseTicketCancelledEvent } from '../booking-outcomes.parser.js';
import { renderTicketCancelledEmail } from '../booking-outcome.template.js';

/**
 * A ticket was cancelled and refunded; tell the traveller the seat is freed.
 *
 * All three of BR-53's channels: the inbox entry and the push are written
 * first, both deduplicated by their key, so a retry after a failed email
 * re-sends only the email.
 */
@Injectable()
export class TicketCancelledConsumer implements EventHandlerPort {
  private readonly logger = new Logger(TicketCancelledConsumer.name);

  constructor(
    private readonly recipients: NotificationRecipientService,
    private readonly emails: NodemailerEmailSender,
    private readonly outcomes: BookingOutcomeNotificationsService,
    private readonly reminders: NotificationInboxRepository,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    const payload = parseTicketCancelledEvent(envelope);
    await this.reminders.cancelRemindersForTicket(
      payload.bookingReference,
      payload.tripId,
      payload.ticketId,
    );
    const recipient = await this.recipients.recipientFor(payload.accountId);

    const dedupKey = `ticket_cancelled:${payload.ticketId}`;

    await this.outcomes.record({
      accountId: payload.accountId,
      dedupKey,
      kind: 'TICKET_CANCELLED',
      language: recipient.language,
      copy: renderTicketCancelledInboxCopy(payload, recipient.language),
      metadata: {
        bookingReference: payload.bookingReference,
        ticketId: payload.ticketId,
        refundPiastres: payload.refundPiastres,
      },
    });

    const content = renderTicketCancelledEmail(payload, recipient.language);
    try {
      await this.emails.send({
        to: recipient.email,
        subject: content.subject,
        text: content.text,
        html: content.html,
      });
    } catch (error: unknown) {
      await this.outcomes.noteFailure(
        { accountId: payload.accountId, dedupKey, kind: 'TICKET_CANCELLED' },
        'email',
        error,
      );
      throw error;
    }

    this.logger.log(
      `Cancellation notified to ${maskEmail(recipient.email)} for booking ${payload.bookingReference} (event ${envelope.id})`,
    );
    return { status: 'handled' };
  }
}
