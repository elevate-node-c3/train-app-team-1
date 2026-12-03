import { describe, expect, it, vi } from 'vitest';

import {
  renderBookingConfirmedInboxCopy,
  renderRefundCompletedInboxCopy,
  renderTicketCancelledInboxCopy,
} from '../booking-outcome-inbox.template.js';
import type { NotificationInboxRepository } from '../notification-inbox.repository.js';
import type { PushSimulatorService } from '../push-simulator.js';
import { BookingOutcomeNotificationsService } from './booking-outcome-notifications.service.js';
import type { UnreadCountService } from './unread-count.service.js';

const ACCOUNT = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function harness(
  options: {
    inserted?: boolean;
    inboxThrows?: Error;
    pushThrows?: Error;
  } = {},
) {
  const order: string[] = [];
  const repository = {
    recordInboxEntry: vi.fn(async () => {
      order.push('inbox');
      if (options.inboxThrows) throw options.inboxThrows;
      return options.inserted ?? true;
    }),
    recordDeliveryFailure: vi.fn(async () => {
      order.push('record-failure');
    }),
    clearDeliveryFailures: vi.fn(async () => {
      order.push('clear-failures');
    }),
  } as unknown as NotificationInboxRepository;

  const push = {
    sendInTx: vi.fn(async () => {
      order.push('push');
      if (options.pushThrows) throw options.pushThrows;
      return true;
    }),
  } as unknown as PushSimulatorService;

  const unitOfWork = {
    withTransaction: async (fn: (ctx: unknown) => Promise<unknown>) => {
      order.push('tx-open');
      try {
        const result = await fn({});
        order.push('tx-commit');
        return result;
      } catch (error: unknown) {
        order.push('tx-rollback');
        throw error;
      }
    },
  };

  const unread = {
    invalidate: vi.fn(async () => {
      order.push('invalidate');
    }),
  } as unknown as UnreadCountService;

  const service = new BookingOutcomeNotificationsService(
    repository,
    push,
    unitOfWork as never,
    unread,
  );
  return { service, repository, push, unread, order };
}

const request = {
  accountId: ACCOUNT,
  dedupKey: 'ticket_cancelled:ticket-1',
  kind: 'TICKET_CANCELLED' as const,
  language: 'en' as const,
  copy: renderTicketCancelledInboxCopy(
    { bookingReference: 'ENR-1', refundPiastres: 7750 },
    'en',
  ),
  metadata: { bookingReference: 'ENR-1' },
};

describe('BookingOutcomeNotificationsService', () => {
  it('writes the inbox entry and the push in one transaction', async () => {
    const { service, order } = harness();

    await expect(service.record(request)).resolves.toBe(true);

    expect(order).toEqual([
      'tx-open',
      'inbox',
      'push',
      'tx-commit',
      'invalidate',
      'clear-failures',
    ]);
  });

  it('invalidates the count only after the transaction commits', async () => {
    const { service, order } = harness();

    await service.record(request);

    // Invalidating inside the transaction would cache the pre-write count.
    expect(order.indexOf('invalidate')).toBeGreaterThan(
      order.indexOf('tx-commit'),
    );
  });

  it('does nothing extra when the event already landed', async () => {
    const { service, unread } = harness({ inserted: false });

    await expect(service.record(request)).resolves.toBe(false);

    // Nothing was written, so nothing is stale.
    expect(unread.invalidate).not.toHaveBeenCalled();
  });

  it('records the inbox failure for an operator, then rethrows', async () => {
    const { service, repository, order } = harness({
      inboxThrows: new Error('connection terminated'),
    });

    await expect(service.record(request)).rejects.toThrow(
      'connection terminated',
    );

    expect(repository.recordDeliveryFailure).toHaveBeenCalledWith({
      dedupKey: request.dedupKey,
      accountId: ACCOUNT,
      channel: 'inbox',
      kind: 'TICKET_CANCELLED',
      errorMessage: 'connection terminated',
    });
    // Recorded after the rollback, so the record is not rolled back with it.
    expect(order.indexOf('record-failure')).toBeGreaterThan(
      order.indexOf('tx-rollback'),
    );
  });

  it('names push as the failing channel when push is what threw', async () => {
    const { service, repository } = harness({
      pushThrows: new Error('push store unavailable'),
    });

    await expect(service.record(request)).rejects.toThrow(
      'push store unavailable',
    );

    expect(repository.recordDeliveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'push' }),
    );
  });

  it('clears an earlier failure once both channels are through', async () => {
    const { service, repository } = harness();

    await service.record(request);

    expect(repository.clearDeliveryFailures).toHaveBeenCalledWith(
      request.dedupKey,
    );
  });

  it('never lets recording a failure hide the failure itself', async () => {
    const { service, repository } = harness({
      inboxThrows: new Error('the real failure'),
    });
    (
      repository.recordDeliveryFailure as unknown as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new Error('failure table is gone too'));

    // The caller must still see the original error, not the bookkeeping one.
    await expect(service.record(request)).rejects.toThrow('the real failure');
  });

  it('records an email failure a caller reports', async () => {
    const { service, repository } = harness();

    await service.noteFailure(
      { accountId: ACCOUNT, dedupKey: 'd', kind: 'TICKET_CANCELLED' },
      'email',
      new Error('SMTP unavailable'),
    );

    expect(repository.recordDeliveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'email',
        errorMessage: 'SMTP unavailable',
      }),
    );
  });
});

describe('booking outcome inbox copy', () => {
  const cases = [
    {
      name: 'booking confirmed',
      copy: (language: 'ar' | 'en') =>
        renderBookingConfirmedInboxCopy(
          {
            bookingCode: 'K7MQ2X',
            originStation: { en: 'El Raml Station', ar: 'محطة الرمل' },
            destinationStation: { en: 'Ramsis Station', ar: 'محطة رمسيس' },
            departureLocalDate: '2099-01-10',
            ticketCount: 2,
          },
          language,
        ),
      arabicMarker: 'محطة الرمل',
      englishMarker: 'El Raml Station',
    },
    {
      name: 'ticket cancelled',
      copy: (language: 'ar' | 'en') =>
        renderTicketCancelledInboxCopy(
          { bookingReference: 'ENR-1', refundPiastres: 7750 },
          language,
        ),
      arabicMarker: '77.50 ج.م',
      englishMarker: '77.50 EGP',
    },
    {
      name: 'refund completed',
      copy: (language: 'ar' | 'en') =>
        renderRefundCompletedInboxCopy(
          {
            bookingReference: 'ENR-1',
            amountPiastres: 7750,
            refundedAtCairoDate: '2026-11-29',
          },
          language,
        ),
      arabicMarker: '77.50 ج.م',
      englishMarker: '77.50 EGP',
    },
  ];

  it.each(cases)('$name stores both languages', (testCase) => {
    const copy = testCase.copy('en');

    for (const field of [
      copy.titleEn,
      copy.titleAr,
      copy.bodyEn,
      copy.bodyAr,
    ]) {
      expect(field.trim()).not.toBe('');
      expect(field).not.toContain('undefined');
      expect(field).not.toContain('NaN');
    }

    // Stored in both, so the reader's language decides at read time.
    expect(copy.bodyAr).toContain(testCase.arabicMarker);
    expect(copy.bodyEn).toContain(testCase.englishMarker);
  });

  it.each(cases)('$name pushes in the account language', (testCase) => {
    expect(testCase.copy('ar').pushBody).toContain(testCase.arabicMarker);
    expect(testCase.copy('en').pushBody).toContain(testCase.englishMarker);
  });

  it('keeps a confirmation push free of the QR payload', () => {
    const copy = cases[0].copy('en');
    const all = [copy.titleEn, copy.titleAr, copy.bodyEn, copy.bodyAr].join(
      ' ',
    );
    // A lock screen is public.
    expect(all).not.toMatch(/eyJ|signature|\bqr\b/i);
  });
});
