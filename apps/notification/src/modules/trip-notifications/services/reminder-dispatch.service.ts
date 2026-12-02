import { Injectable, Logger } from '@nestjs/common';
import { maskEmail } from '@app/common/logging/pii-redactor.js';

import { NotificationRecipientService } from '../../booking-outcomes/notification-recipient.service.js';
import { NodemailerEmailSender } from '../../verification-emails/email-sender.js';
import { renderTripReminderInboxCopy } from '../booking-outcome-inbox.template.js';
import type { NotificationKind } from '../notification-kinds.js';
import { NotificationInboxRepository } from '../notification-inbox.repository.js';
import { BookingOutcomeNotificationsService } from './booking-outcome-notifications.service.js';

export const REMINDER_BATCH_SIZE = 50;

/**
 * Sends the reminders TA-112 scheduled. Its rows were seeded but nothing ever
 * fired them, so no traveller had been reminded of anything.
 *
 * A reminder is leased rather than marked sent up front, and only marked sent
 * once its channels are written, so a process that dies mid-delivery leaves the
 * reminder to come due again instead of losing it. Everything the copy needs
 * was denormalised at seed time, so this calls no other service.
 */
@Injectable()
export class ReminderDispatchService {
  private readonly logger = new Logger(ReminderDispatchService.name);

  constructor(
    private readonly repository: NotificationInboxRepository,
    private readonly recipients: NotificationRecipientService,
    private readonly emails: NodemailerEmailSender,
    private readonly outcomes: BookingOutcomeNotificationsService,
  ) {}

  /** The number of reminders claimed, so a caller can drain in batches. */
  async runOnce(limit = REMINDER_BATCH_SIZE, now = new Date()): Promise<number> {
    const due = await this.repository.claimDueReminders(now, limit);

    for (const reminder of due) {
      try {
        await this.send(reminder);
      } catch (error: unknown) {
        // The lease expires and this reminder comes due again.
        this.logger.warn(
          `Reminder ${reminder.id} failed, will come due again: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return due.length;
  }

  private async send(
    reminder: Awaited<
      ReturnType<NotificationInboxRepository['claimDueReminders']>
    >[number],
  ): Promise<void> {
    const leadHours = reminder.leadHours === 2 ? 2 : 24;
    const kind: NotificationKind =
      leadHours === 2 ? 'TRIP_REMINDER_2H' : 'TRIP_REMINDER_24H';

    /*
     * Rows seeded before the copy columns existed cannot be rendered, and no
     * lookup would help: notification holds no trip data of its own. Retrying
     * forever would be worse than retiring them, and none of them ever fired.
     */
    if (
      !reminder.originNameEn ||
      !reminder.destinationNameEn ||
      !reminder.departureLocalDate ||
      !reminder.departureLocalTime
    ) {
      await this.repository.markReminderSent(reminder.id);
      this.logger.warn(
        `Reminder ${reminder.id} retired: seeded before its copy was stored`,
      );
      return;
    }

    const recipient = await this.recipients.recipientFor(reminder.accountId);

    const copy = renderTripReminderInboxCopy(
      {
        bookingReference: reminder.bookingCode ?? reminder.bookingReference,
        originStation: {
          en: reminder.originNameEn,
          ar: reminder.originNameAr ?? reminder.originNameEn,
        },
        destinationStation: {
          en: reminder.destinationNameEn,
          ar: reminder.destinationNameAr ?? reminder.destinationNameEn,
        },
        departureLocalDate: reminder.departureLocalDate,
        departureLocalTime: reminder.departureLocalTime,
        leadHours,
      },
      recipient.language,
    );

    await this.outcomes.record({
      accountId: reminder.accountId,
      dedupKey: `trip_reminder:${reminder.ticketId}:${leadHours}`,
      kind,
      language: recipient.language,
      copy,
      metadata: {
        bookingReference: reminder.bookingReference,
        bookingCode: reminder.bookingCode,
        ticketId: reminder.ticketId,
        tripId: reminder.tripId,
        leadHours,
      },
    });

    await this.emails.send({
      to: recipient.email,
      subject: copy.pushTitle,
      text: copy.pushBody,
    });

    await this.repository.markReminderSent(reminder.id);

    this.logger.log(
      `${leadHours}h reminder sent to ${maskEmail(recipient.email)} for ticket ${reminder.ticketId}`,
    );
  }
}
