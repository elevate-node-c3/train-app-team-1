import { Injectable, Logger, Optional } from '@nestjs/common';
import QRCode from 'qrcode';
import { maskEmail } from '@app/common/logging/pii-redactor.js';
import type { EventEnvelope } from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';

import { NotificationRecipientService } from '../booking-outcomes/notification-recipient.service.js';
import { NotificationInboxRepository } from '../trip-notifications/notification-inbox.repository.js';
import { renderBookingConfirmedInboxCopy } from '../trip-notifications/booking-outcome-inbox.template.js';
import { BookingOutcomeNotificationsService } from '../trip-notifications/services/booking-outcome-notifications.service.js';
import { NodemailerEmailSender } from '../verification-emails/email-sender.js';
import { parseBookingConfirmedEvent } from './booking-confirmed.parser.js';
import {
  qrContentId,
  renderBookingConfirmedEmail,
} from './booking-confirmed.template.js';

/**
 * `booking.confirmed` becomes one email carrying every ticket (BR-53).
 *
 * Booking's event already carries each ticket as issued, with its signed QR,
 * so notification asks booking for nothing and never reads its database. The
 * QR images are drawn here from booking's signed payload; drawing a picture of
 * a payload signs nothing, so the signature stays booking's alone.
 *
 * Exactly once per event: the consumer claims the event id in
 * `processed_event` before this runs, so a redelivery is acknowledged without
 * a second email. If notification is down, the event waits in its durable
 * queue and is retried indefinitely; the booking is confirmed regardless
 * (BR-54).
 */
@Injectable()
export class BookingConfirmedConsumer implements EventHandlerPort {
  private readonly logger = new Logger(BookingConfirmedConsumer.name);

  constructor(
    private readonly recipients: NotificationRecipientService,
    private readonly emails: NodemailerEmailSender,
    @Optional() private readonly inbox?: NotificationInboxRepository,
    @Optional() private readonly outcomes?: BookingOutcomeNotificationsService,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    const payload = parseBookingConfirmedEvent(envelope);
    if (this.inbox) {
      const tripIds = [...new Set(payload.tickets.map((ticket) => ticket.tripId))];
      if (await this.inbox.hasCancelledTrip(tripIds)) {
        this.logger.log(
          `Skipped booking.confirmed ${envelope.id} for booking ${payload.bookingReference}: referenced trip was cancelled`,
        );
        return { status: 'skipped', skipReason: 'trip_cancelled' };
      }
    }
    const recipient = await this.recipients.recipientFor(payload.accountId);

    const attachments = await Promise.all(
      payload.tickets.map(async (ticket) => ({
        filename: `${ticket.ticketNumber}.png`,
        content: await QRCode.toBuffer(ticket.qr, {
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 360,
        }),
        contentType: 'image/png',
        cid: qrContentId(ticket.ticketNumber),
      })),
    );
    const [first] = payload.tickets;
    if (this.outcomes && first) {
      await this.outcomes.record({
        accountId: payload.accountId,
        dedupKey: `booking_confirmed:${payload.bookingReference}`,
        kind: 'BOOKING_CONFIRMED',
        language: recipient.language,
        copy: renderBookingConfirmedInboxCopy(
          {
            bookingCode: payload.bookingCode,
            originStation: first.boarding.name,
            destinationStation: first.alighting.name,
            departureLocalDate: first.boarding.at.localDate,
            ticketCount: payload.tickets.length,
          },
          recipient.language,
        ),
        // A lock screen is public: no QR payload, no passenger national ID.
        metadata: {
          bookingReference: payload.bookingReference,
          bookingCode: payload.bookingCode,
          ticketCount: payload.tickets.length,
        },
      });
    }

    if (this.inbox) {
      await this.inbox.seedRemindersForBooking(
        payload.bookingReference,
        payload.accountId,
        payload.tickets,
        payload.bookingCode,
      );
    }

    const content = renderBookingConfirmedEmail(payload, recipient.language);

    try {
      await this.emails.send({
        to: recipient.email,
        subject: content.subject,
        text: content.text,
        html: content.html,
        attachments,
      });
    } catch (error: unknown) {
      await this.outcomes?.noteFailure(
        {
          accountId: payload.accountId,
          dedupKey: `booking_confirmed:${payload.bookingReference}`,
          kind: 'BOOKING_CONFIRMED',
        },
        'email',
        error,
      );
      throw error;
    }

    this.logger.log(
      `Confirmation email with ${payload.tickets.length} ticket(s) sent to ${maskEmail(recipient.email)} for booking ${payload.bookingReference} (event ${envelope.id})`,
    );
    return { status: 'handled' };
  }
}
