import { Injectable, Logger } from '@nestjs/common';
import { maskEmail } from '@app/common/logging/pii-redactor.js';

import { NotificationRecipientService } from '../../booking-outcomes/notification-recipient.service.js';
import { NodemailerEmailSender } from '../../verification-emails/email-sender.js';
import { renderTripReminderInboxCopy } from '../booking-outcome-inbox.template.js';
import type { NotificationKind } from '../notification-kinds.js';
import { NotificationInboxRepository } from '../notification-inbox.repository.js';
import { BookingOutcomeNotificationsService } from './booking-outcome-notifications.service.js';

export const REMINDER_BATCH_SIZE = 50;
export const REMINDER_SEND_CONCURRENCY = 10;

/**
 * After this many leased attempts a reminder is retired rather than retried
 * forever. The lease already spaces the attempts out, so this is the backoff's
 * end, and the failure is recorded for an operator (PLAT-4).
 */
export const REMINDER_MAX_ATTEMPTS = 5;

/**
 * Sends the durable leg reminders.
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

    for (let index = 0; index < due.length; index += REMINDER_SEND_CONCURRENCY) {
      const batch = due.slice(index, index + REMINDER_SEND_CONCURRENCY);
      await Promise.all(
        batch.map(async (claim) => {
          try {
            await this.send(claim, now);
          } catch (error: unknown) {
            await this.noteAttemptFailed(claim, error);
          }
        }),
      );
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
    claim: { id: string; attempts: number },
    now: Date,
  ): Promise<void> {
    let reminder = await this.repository.reminderForDispatch(claim.id);
    if (!reminder) return;

    if (reminder.effectiveDepartureAt <= now) {
      await this.repository.dropReminder(reminder.id, 'boarding_departed');
      return;
    }
    if (reminder.remindAt > now) return;

    const leadHours = reminder.leadHours === 2 ? 2 : 24;
    const kind: NotificationKind =
      leadHours === 2 ? 'TRIP_REMINDER_2H' : 'TRIP_REMINDER_24H';

    const recipient = await this.recipients.recipientFor(reminder.accountId);
    reminder = await this.repository.reminderForDispatch(claim.id);
    if (!reminder) return;

    const channelSubmissionAt = new Date();
    if (reminder.effectiveDepartureAt <= channelSubmissionAt) {
      await this.repository.dropReminder(reminder.id, 'boarding_departed');
      return;
    }
    if (reminder.remindAt > channelSubmissionAt) return;

    // Legacy rows may lack passenger or train details that booking no longer
    // publishes for an already-processed event.
    if (
      !reminder.originNameEn ||
      !reminder.destinationNameEn ||
      reminder.trainNumber === null ||
      reminder.passengers.length === 0 ||
      reminder.passengers.some(
        (passenger) =>
          !passenger.passengerName?.trim() ||
          passenger.coachNumber === null ||
          !passenger.seatNumber?.trim(),
      )
    ) {
      await this.repository.dropReminder(
        reminder.id,
        'missing_reminder_details',
      );
      this.logger.warn(
        `Reminder ${reminder.id} dropped: required travel details are missing`,
      );
      return;
    }

    const copy = renderTripReminderInboxCopy(
      {
        bookingReference: reminder.bookingCode ?? reminder.bookingReference,
        trainNumber: reminder.trainNumber,
        originStation: {
          en: reminder.originNameEn,
          ar: reminder.originNameAr ?? reminder.originNameEn,
        },
        destinationStation: {
          en: reminder.destinationNameEn,
          ar: reminder.destinationNameAr ?? reminder.destinationNameEn,
        },
        departureAt: reminder.effectiveDepartureAt,
        passengers: reminder.passengers,
        leadHours,
      },
      recipient.language,
    );
    const dedupKey = [
      'trip_reminder',
      reminder.bookingReference,
      reminder.tripId,
      reminder.boardingStationId,
      reminder.destinationStationId,
      leadHours,
    ].join(':');

    await this.outcomes.record({
      accountId: reminder.accountId,
      dedupKey,
      kind,
      language: recipient.language,
      copy,
      metadata: {
        bookingReference: reminder.bookingReference,
        bookingCode: reminder.bookingCode,
        tripId: reminder.tripId,
        passengers: reminder.passengers.map((passenger) => ({
          ticketId: passenger.ticketId,
          passengerName: passenger.passengerName,
          coachNumber: passenger.coachNumber,
          seatNumber: passenger.seatNumber,
        })),
        leadHours,
      },
    });

    const failureRef = {
      accountId: reminder.accountId,
      dedupKey,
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
      `${leadHours}h reminder sent to ${maskEmail(recipient.email)} for booking ${reminder.bookingReference}`,
    );
  }
}
