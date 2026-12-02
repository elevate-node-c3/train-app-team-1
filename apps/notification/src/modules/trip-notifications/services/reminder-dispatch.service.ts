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
 * After this many leased attempts a reminder is retired rather than retried
 * forever. The lease already spaces the attempts out, so this is the backoff's
 * end, and the failure is recorded for an operator (PLAT-4).
 */
export const REMINDER_MAX_ATTEMPTS = 5;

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
        await this.noteAttemptFailed(reminder, error);
      }
    }

    return due.length;
  }

  /**
   * The backoff's end. The lease already spaced the attempts out; once they are
   * used up the reminder is retired so it stops coming due forever, and the
   * channel that failed is already recorded for an operator (PLAT-4).
   */
  private async noteAttemptFailed(
    reminder: { id: string; attempts?: number },
    error: unknown,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const attempts = reminder.attempts ?? 1;

    if (attempts >= REMINDER_MAX_ATTEMPTS) {
      await this.repository.markReminderFailed(reminder.id);
      this.logger.error(
        `Reminder ${reminder.id} gave up after ${attempts} attempts: ${message}`,
      );
      return;
    }

    this.logger.warn(
      `Reminder ${reminder.id} failed on attempt ${attempts}, will come due again: ${message}`,
    );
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

    const failureRef = {
      accountId: reminder.accountId,
      dedupKey: `trip_reminder:${reminder.ticketId}:${leadHours}`,
      kind,
    };

    try {
      await this.emails.send({
        to: recipient.email,
        subject: copy.pushTitle,
        text: copy.pushBody,
      });
    } catch (error: unknown) {
      await this.outcomes.noteFailure(failureRef, 'email', error);
      throw error;
    }

    await this.repository.markReminderSent(reminder.id);

    this.logger.log(
      `${leadHours}h reminder sent to ${maskEmail(recipient.email)} for ticket ${reminder.ticketId}`,
    );
  }
}
