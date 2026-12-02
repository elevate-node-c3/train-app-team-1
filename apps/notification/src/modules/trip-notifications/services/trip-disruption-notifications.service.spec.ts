import { describe, expect, it, vi } from 'vitest';
import { TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE } from '@app/contracts';

import { TripDisruptionNotificationsService } from './trip-disruption-notifications.service.js';

describe('TripDisruptionNotificationsService', () => {
  it('sends one email, one inbox entry, one push, cancels reminders, and emits notified event per cancelled booking', async () => {
    const repo = {
      hasInboxDedupKey: vi.fn().mockResolvedValue(false),
      recordInboxEntry: vi.fn().mockResolvedValue(true),
      cancelRemindersForBooking: vi.fn().mockResolvedValue(undefined),
    };
    const recipients = {
      recipientFor: vi.fn().mockResolvedValue({
        accountId: 'acc-1',
        email: 'sara@example.com',
        language: 'ar',
      }),
    };
    const emails = { send: vi.fn().mockResolvedValue(undefined) };
    const push = { sendInTx: vi.fn().mockResolvedValue(true) };
    const outbox = { append: vi.fn().mockResolvedValue(undefined) };
    const uow = {
      withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => fn({}),
    };

    // The count has one owner now; the service only tells it to invalidate.
    const unread = {
      current: vi.fn().mockResolvedValue(0),
      invalidate: vi.fn().mockResolvedValue(undefined),
    };

    const service = new TripDisruptionNotificationsService(
      repo as never,
      recipients as never,
      emails as never,
      push as never,
      uow as never,
      outbox as never,
      unread as never,
    );

    await service.handleBookingVoided(
      {
        cancellationId: 'cancel-1',
        tripId: 'trip-1',
        trainNumber: 916,
        serviceDate: '2026-10-27',
        bookingReference: 'book-1',
        bookingCode: 'ABC123',
        accountId: 'acc-1',
        paymentReference: 'ch-1',
        reason: 'track maintenance',
        isRoundTrip: true,
        otherLegValid: true,
        tickets: [
          {
            ticketId: 'tkt-1',
            ticketNumber: 'TKT-1',
            passengerName: 'Sara',
            boardingStation: { en: 'Cairo', ar: 'القاهرة' },
            alightingStation: { en: 'Alex', ar: 'الإسكندرية' },
            scheduledDeparture: {
              localDate: '2026-10-27',
              localTime: '08:00',
              utcOffset: '+02:00',
              iso: '2026-10-27T08:00:00+02:00',
              timeZone: 'Africa/Cairo',
            },
            farePiastres: 6550,
            feeSharePiastres: 459,
            refundPiastres: 7009,
          },
        ],
        totalRefundPiastres: 7009,
      },
      'corr-1',
    );

    expect(emails.send).toHaveBeenCalledTimes(1);
    expect(emails.send.mock.calls[0][0].text).toContain('الإلغاء');
    expect(emails.send.mock.calls[0][0].text).toContain('الاتجاه الآخر');
    expect(repo.recordInboxEntry).toHaveBeenCalledTimes(1);
    expect(push.sendInTx).toHaveBeenCalledTimes(1);
    expect(push.sendInTx.mock.calls[0][1].language).toBe('ar');
    expect(repo.cancelRemindersForBooking).toHaveBeenCalledWith(
      expect.anything(),
      'book-1',
      'trip-1',
    );
    expect(outbox.append).toHaveBeenCalledTimes(1);
    expect(outbox.append.mock.calls[0][1].type).toBe(
      TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
    );
  });

  it('sends one bilingual delay notification stating whether free cancellation is open', async () => {
    const repo = {
      hasInboxDedupKey: vi.fn().mockResolvedValue(false),
      recordInboxEntry: vi.fn().mockResolvedValue(true),
    };
    const recipients = {
      recipientFor: vi.fn().mockResolvedValue({
        accountId: 'acc-1',
        email: 'sara@example.com',
        language: 'en',
      }),
    };
    const emails = { send: vi.fn().mockResolvedValue(undefined) };
    const push = { sendInTx: vi.fn().mockResolvedValue(true) };
    const outbox = { append: vi.fn() };
    const uow = {
      withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => fn({}),
    };

    // The count has one owner now; the service only tells it to invalidate.
    const unread = {
      current: vi.fn().mockResolvedValue(0),
      invalidate: vi.fn().mockResolvedValue(undefined),
    };

    const service = new TripDisruptionNotificationsService(
      repo as never,
      recipients as never,
      emails as never,
      push as never,
      uow as never,
      outbox as never,
      unread as never,
    );

    await service.handleBookingAffectedByDelay({
      tripId: 'trip-1',
      trainNumber: 916,
      serviceDate: '2026-10-27',
      delaySequence: 2,
      bookingReference: 'book-1',
      bookingCode: 'ABC123',
      accountId: 'acc-1',
      deltaMinutes: 20,
      reason: 'signal fault',
      tickets: [
        {
          ticketId: 'tkt-1',
          ticketNumber: 'TKT-1',
          passengerName: 'Sara',
          boardingStation: { en: 'Banha', ar: 'بنها' },
          alightingStation: { en: 'Alex', ar: 'الإسكندرية' },
          scheduledBoarding: {
            localDate: '2026-10-27',
            localTime: '08:45',
            utcOffset: '+02:00',
            iso: '2026-10-27T08:45:00+02:00',
            timeZone: 'Africa/Cairo',
          },
          effectiveBoarding: {
            localDate: '2026-10-27',
            localTime: '09:50',
            utcOffset: '+02:00',
            iso: '2026-10-27T09:50:00+02:00',
            timeZone: 'Africa/Cairo',
          },
          scheduledAlighting: {
            localDate: '2026-10-27',
            localTime: '11:00',
            utcOffset: '+02:00',
            iso: '2026-10-27T11:00:00+02:00',
            timeZone: 'Africa/Cairo',
          },
          effectiveAlighting: {
            localDate: '2026-10-27',
            localTime: '12:05',
            utcOffset: '+02:00',
            iso: '2026-10-27T12:05:00+02:00',
            timeZone: 'Africa/Cairo',
          },
          boardingDelayMinutes: 65,
          alightingDelayMinutes: 65,
          freeCancellationOpen: true,
        },
      ],
    });

    expect(emails.send).toHaveBeenCalledTimes(1);
    expect(emails.send.mock.calls[0][0].text).toContain(
      'Free cancellation (100% fare refund) is now open',
    );
    expect(push.sendInTx).toHaveBeenCalledTimes(1);
    expect(outbox.append).not.toHaveBeenCalled();
  });
});
