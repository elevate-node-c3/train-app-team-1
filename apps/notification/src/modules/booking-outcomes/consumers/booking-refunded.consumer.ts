import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { maskEmail } from '@app/common/logging/pii-redactor.js';
import {
  REASON_TRIP_CANCELLED_BY_ENR,
  type EventEnvelope,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import { NotificationInboxRepository } from '../../trip-notifications/notification-inbox.repository.js';
import { PushSimulatorService } from '../../trip-notifications/push-simulator.js';
import { NotificationRecipientService } from '../notification-recipient.service.js';
import { NodemailerEmailSender } from '../../verification-emails/email-sender.js';
import { parseBookingRefundedEvent } from '../booking-outcomes.parser.js';
import { renderBookingRefundedEmail } from '../booking-outcome.template.js';

/** No seat was left after a late payment; tell the traveller they were refunded in full. */
@Injectable()
export class BookingRefundedConsumer implements EventHandlerPort {
  private readonly logger = new Logger(BookingRefundedConsumer.name);

  constructor(
    private readonly recipients: NotificationRecipientService,
    private readonly emails: NodemailerEmailSender,
    @Optional() private readonly inbox?: NotificationInboxRepository,
    @Optional() private readonly push?: PushSimulatorService,
    @Optional() @Inject(UNIT_OF_WORK) private readonly unitOfWork?: UnitOfWorkPort,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    const payload = parseBookingRefundedEvent(envelope);
    const recipient = await this.recipients.recipientFor(payload.accountId);

    const content = renderBookingRefundedEmail(payload, recipient.language);
    await this.emails.send({
      to: recipient.email,
      subject: content.subject,
      text: content.text,
      html: content.html,
    });

    if (
      payload.reasonKey === REASON_TRIP_CANCELLED_BY_ENR &&
      this.inbox &&
      this.push &&
      this.unitOfWork
    ) {
      const en = renderBookingRefundedEmail(payload, 'en');
      const ar = renderBookingRefundedEmail(payload, 'ar');
      const dedupKey = `booking_refunded:${payload.bookingReference}`;
      await this.unitOfWork.withTransaction(async (ctx) => {
        await this.inbox!.recordInboxEntry(ctx, {
          accountId: payload.accountId,
          dedupKey,
          kind: 'TRIP_CANCELLED_MID_PAYMENT_REFUNDED',
          titleEn: en.subject,
          titleAr: ar.subject,
          bodyEn: en.text,
          bodyAr: ar.text,
          metadata: {
            bookingReference: payload.bookingReference,
            amountPiastres: payload.amountPiastres,
            reasonKey: payload.reasonKey,
          },
        });
        await this.push!.sendInTx(ctx, {
          accountId: payload.accountId,
          dedupKey,
          kind: 'TRIP_CANCELLED_MID_PAYMENT_REFUNDED',
          language: recipient.language,
          title: content.subject,
          body: content.text,
          data: { bookingReference: payload.bookingReference },
        });
      });
    }

    this.logger.log(
      `Refund email sent to ${maskEmail(recipient.email)} for booking ${payload.bookingReference} (event ${envelope.id})`,
    );
    return { status: 'handled' };
  }
}
