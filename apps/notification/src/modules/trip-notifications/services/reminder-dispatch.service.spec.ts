import { describe, expect, it, vi } from 'vitest';

import type { NotificationInboxRepository } from '../notification-inbox.repository.js';
import type { BookingOutcomeNotificationsService } from './booking-outcome-notifications.service.js';
import {
  REMINDER_MAX_ATTEMPTS,
  ReminderDispatchService,
} from './reminder-dispatch.service.js';

const ACCOUNT = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function reminder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'reminder-1',
    bookingReference: '11111111-1111-4111-8111-111111111111',
    bookingCode: 'K7MQ2X',
    ticketId: 'ticket-1',
    tripId: 'trip-1',
    accountId: ACCOUNT,
    leadHours: 24,
    attempts: 1,
    originNameEn: 'El Raml Station',
    originNameAr: 'محطة الرمل',
    destinationNameEn: 'Ramsis Station',
    destinationNameAr: 'محطة رمسيس',
    departureLocalDate: '2099-01-10',
    departureLocalTime: '12:30',
    ...overrides,
  };
}

function harness(due: Record<string, unknown>[], language: 'ar' | 'en' = 'en') {
  const repository = {
    claimDueReminders: vi.fn(async () => due),
    markReminderSent: vi.fn(async () => {}),
    markReminderFailed: vi.fn(async () => {}),
  } as unknown as NotificationInboxRepository;

  const recipients = {
    recipientFor: vi.fn(async () => ({
      email: 'traveller@example.com',
      language,
    })),
  };
  const emails = { send: vi.fn(async () => {}) };
  const outcomes = {
    record: vi.fn(async () => true),
    noteFailure: vi.fn(async () => {}),
  } as unknown as BookingOutcomeNotificationsService;

  const service = new ReminderDispatchService(
    repository,
    recipients as never,
    emails as never,
    outcomes,
  );
  return { service, repository, emails, outcomes, recipients };
}

describe('ReminderDispatchService', () => {
  it('sends a due reminder on all three channels and only then marks it sent', async () => {
    const { service, repository, emails, outcomes } = harness([reminder()]);

    await expect(service.runOnce()).resolves.toBe(1);

    expect(outcomes.record).toHaveBeenCalledTimes(1);
    expect(emails.send).toHaveBeenCalledTimes(1);
    expect(repository.markReminderSent).toHaveBeenCalledWith('reminder-1');

    const recorded = (outcomes.record as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(recorded.kind).toBe('TRIP_REMINDER_24H');
    expect(recorded.dedupKey).toBe('trip_reminder:ticket-1:24');
  });

  it('distinguishes the 2 hour reminder from the 24 hour one', async () => {
    const { service, outcomes } = harness([reminder({ leadHours: 2 })]);

    await service.runOnce();

    const recorded = (outcomes.record as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(recorded.kind).toBe('TRIP_REMINDER_2H');
    expect(recorded.dedupKey).toBe('trip_reminder:ticket-1:2');
    expect(recorded.copy.titleEn).toBe('Your trip departs in 2 hours');
  });

  it('writes the reminder in the account language', async () => {
    const { service, outcomes, emails } = harness([reminder()], 'ar');

    await service.runOnce();

    const recorded = (outcomes.record as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(recorded.copy.pushTitle).toBe('رحلتك غدًا');
    // Both languages are still stored for the inbox to render later.
    expect(recorded.copy.titleEn).toBe('Your trip is tomorrow');
    expect(
      (emails.send as ReturnType<typeof vi.fn>).mock.calls[0][0].subject,
    ).toBe('رحلتك غدًا');
  });

  it('does not mark a reminder sent when a channel fails', async () => {
    const { service, repository, emails } = harness([reminder()]);
    (emails.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('SMTP down'),
    );

    // The batch still completes; the lease expires and it comes due again.
    await expect(service.runOnce()).resolves.toBe(1);
    expect(repository.markReminderSent).not.toHaveBeenCalled();
  });

  it('keeps one failure from stopping the rest of the batch', async () => {
    const { service, emails, repository } = harness([
      reminder({ id: 'reminder-1', ticketId: 'ticket-1' }),
      reminder({ id: 'reminder-2', ticketId: 'ticket-2' }),
    ]);
    (emails.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('SMTP down'),
    );

    await expect(service.runOnce()).resolves.toBe(2);

    expect(emails.send).toHaveBeenCalledTimes(2);
    expect(repository.markReminderSent).toHaveBeenCalledTimes(1);
    expect(repository.markReminderSent).toHaveBeenCalledWith('reminder-2');
  });

  it('retires a row seeded before its copy existed instead of looping', async () => {
    const { service, repository, outcomes, emails } = harness([
      reminder({ originNameEn: null, departureLocalDate: null }),
    ]);

    await service.runOnce();

    expect(outcomes.record).not.toHaveBeenCalled();
    expect(emails.send).not.toHaveBeenCalled();
    // Marked sent so it stops coming due forever; it could never be rendered.
    expect(repository.markReminderSent).toHaveBeenCalledWith('reminder-1');
  });

  it('retires a reminder once its attempts are used up', async () => {
    const { service, repository, emails, outcomes } = harness([
      reminder({ attempts: REMINDER_MAX_ATTEMPTS }),
    ]);
    (emails.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('SMTP down'),
    );

    await service.runOnce();

    // The email failure is visible to an operator, and it stops coming due.
    expect(outcomes.noteFailure).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'TRIP_REMINDER_24H' }),
      'email',
      expect.any(Error),
    );
    expect(repository.markReminderFailed).toHaveBeenCalledWith('reminder-1');
    expect(repository.markReminderSent).not.toHaveBeenCalled();
  });

  it('keeps retrying while attempts remain', async () => {
    const { service, repository, emails } = harness([
      reminder({ attempts: REMINDER_MAX_ATTEMPTS - 1 }),
    ]);
    (emails.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('SMTP down'),
    );

    await service.runOnce();

    expect(repository.markReminderFailed).not.toHaveBeenCalled();
  });

  it('reports nothing to do when no reminder is due', async () => {
    const { service, emails } = harness([]);

    await expect(service.runOnce()).resolves.toBe(0);
    expect(emails.send).not.toHaveBeenCalled();
  });
});
