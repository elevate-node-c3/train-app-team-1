import { describe, expect, it } from 'vitest';
import type {
  BookingAffectedByDelayPayloadV1,
  SupportedLanguage,
  TripCancellationBookingVoidedPayloadV1,
} from '@app/contracts';

import { renderBookingRefundedEmail } from '../booking-outcomes/booking-outcome.template.js';
import {
  renderBookingConfirmedInboxCopy,
  renderRefundCompletedInboxCopy,
  renderTicketCancelledInboxCopy,
  renderTripReminderInboxCopy,
} from './booking-outcome-inbox.template.js';
import { NOTIFICATION_KINDS, type NotificationKind } from './notification-kinds.js';
import {
  renderTripCancellationBookingCopy,
  renderTripDelayBookingCopy,
} from './trip-disruption.template.js';

/** What every kind must be able to produce, in both languages. */
interface StoredCopy {
  titleEn: string;
  titleAr: string;
  bodyEn: string;
  bodyAr: string;
}

const STATIONS = {
  boarding: { en: 'El Raml Station', ar: 'محطة الرمل' },
  alighting: { en: 'Ramsis Station', ar: 'محطة رمسيس' },
};

const at = (iso: string) => ({
  localDate: iso.slice(0, 10),
  localTime: iso.slice(11, 16),
  utcOffset: '+02:00',
  iso,
  timeZone: 'Africa/Cairo',
});

const CANCELLED: TripCancellationBookingVoidedPayloadV1 = {
  cancellationId: 'cancel-1',
  tripId: 'trip-1',
  trainNumber: 916,
  serviceDate: '2099-01-10',
  bookingReference: '11111111-1111-4111-8111-111111111111',
  bookingCode: 'K7MQ2X',
  accountId: 'account-1',
  paymentReference: 'charge-1',
  reason: 'TRIP_CANCELLED_BY_ENR',
  isRoundTrip: false,
  otherLegValid: false,
  totalRefundPiastres: 31_000,
  tickets: [
    {
      ticketId: 'ticket-1',
      ticketNumber: 'TKT-1',
      passengerName: 'Omar Khaled',
      boardingStation: STATIONS.boarding,
      alightingStation: STATIONS.alighting,
      scheduledDeparture: at('2099-01-10T12:30:00+02:00'),
      farePiastres: 15_500,
      feeSharePiastres: 0,
      refundPiastres: 15_500,
    },
  ],
};

const DELAYED: BookingAffectedByDelayPayloadV1 = {
  tripId: 'trip-1',
  trainNumber: 916,
  serviceDate: '2099-01-10',
  delaySequence: 1,
  bookingReference: '11111111-1111-4111-8111-111111111111',
  bookingCode: 'K7MQ2X',
  accountId: 'account-1',
  deltaMinutes: 30,
  reason: 'TRACK_WORKS',
  tickets: [
    {
      ticketId: 'ticket-1',
      ticketNumber: 'TKT-1',
      passengerName: 'Omar Khaled',
      boardingStation: STATIONS.boarding,
      alightingStation: STATIONS.alighting,
      scheduledBoarding: at('2099-01-10T12:30:00+02:00'),
      effectiveBoarding: at('2099-01-10T13:00:00+02:00'),
      scheduledAlighting: at('2099-01-10T16:00:00+02:00'),
      effectiveAlighting: at('2099-01-10T16:30:00+02:00'),
      boardingDelayMinutes: 30,
      alightingDelayMinutes: 30,
      freeCancellationOpen: true,
    },
  ],
};

/**
 * Every kind the inbox can hold, mapped to the copy it renders. The map is
 * asserted to cover `NOTIFICATION_KINDS` exactly, so adding a kind without
 * giving it Arabic and English copy fails here before it can fail a traveller.
 */
const COPY_BY_KIND: Record<
  NotificationKind,
  (language: SupportedLanguage) => StoredCopy
> = {
  TRIP_CANCELLED: (language) =>
    renderTripCancellationBookingCopy(CANCELLED, language),
  TRIP_DELAYED: (language) => renderTripDelayBookingCopy(DELAYED, language),
  // booking-refunded builds its stored copy from the email in each language.
  TRIP_CANCELLED_MID_PAYMENT_REFUNDED: () => {
    const payload = { bookingReference: 'ENR-1', amountPiastres: 31_000 };
    const en = renderBookingRefundedEmail(payload, 'en');
    const ar = renderBookingRefundedEmail(payload, 'ar');
    return {
      titleEn: en.subject,
      titleAr: ar.subject,
      bodyEn: en.text,
      bodyAr: ar.text,
    };
  },
  BOOKING_CONFIRMED: (language) =>
    renderBookingConfirmedInboxCopy(
      {
        bookingCode: 'K7MQ2X',
        originStation: STATIONS.boarding,
        destinationStation: STATIONS.alighting,
        departureLocalDate: '2099-01-10',
        ticketCount: 2,
      },
      language,
    ),
  TICKET_CANCELLED: (language) =>
    renderTicketCancelledInboxCopy(
      { bookingReference: 'ENR-1', refundPiastres: 7_750 },
      language,
    ),
  REFUND_COMPLETED: (language) =>
    renderRefundCompletedInboxCopy(
      {
        bookingReference: 'ENR-1',
        amountPiastres: 7_750,
        refundedAtCairoDate: '2026-11-29',
      },
      language,
    ),
  TRIP_REMINDER_24H: (language) => reminderCopy(24, language),
  TRIP_REMINDER_2H: (language) => reminderCopy(2, language),
};

function reminderCopy(
  leadHours: 24 | 2,
  language: SupportedLanguage,
): StoredCopy {
  return renderTripReminderInboxCopy(
    {
      bookingReference: 'K7MQ2X',
      trainNumber: 916,
      originStation: STATIONS.boarding,
      destinationStation: STATIONS.alighting,
      departureAt: new Date('2099-01-10T10:30:00.000Z'),
      passengers: [
        {
          passengerName: 'Omar Khaled',
          coachNumber: 5,
          seatNumber: '44',
        },
      ],
      leadHours,
    },
    language,
  );
}

function storedFields(copy: StoredCopy): [string, string][] {
  return [
    ['titleEn', copy.titleEn],
    ['titleAr', copy.titleAr],
    ['bodyEn', copy.bodyEn],
    ['bodyAr', copy.bodyAr],
  ];
}

describe('notification copy coverage (BR-56)', () => {
  it('covers every kind the inbox can hold, and no more', () => {
    expect(Object.keys(COPY_BY_KIND).sort()).toEqual(
      [...NOTIFICATION_KINDS].sort(),
    );
  });

  it.each(NOTIFICATION_KINDS)('%s has Arabic and English copy', (kind) => {
    const render = COPY_BY_KIND[kind];
    expect(render, `${kind} has no copy`).toBeDefined();

    for (const language of ['ar', 'en'] as SupportedLanguage[]) {
      const copy = render(language);

      // Only the four stored strings; a renderer may also return its email.
      for (const [field, value] of storedFields(copy)) {
        expect(value, `${kind}.${field} (${language}) is empty`).toBeTruthy();
        expect(value.trim(), `${kind}.${field} (${language})`).not.toBe('');
        expect(value, `${kind}.${field} (${language})`).not.toContain(
          'undefined',
        );
        expect(value, `${kind}.${field} (${language})`).not.toContain('NaN');
        expect(value, `${kind}.${field} (${language})`).not.toContain(
          '[object Object]',
        );
      }
    }
  });

  it.each(NOTIFICATION_KINDS)('%s stores Arabic distinct from English', (kind) => {
    const copy = COPY_BY_KIND[kind]('en');

    // Untranslated copy is the failure this catches: both fields identical
    // means one language was never written.
    expect(copy.titleAr, `${kind} title is not translated`).not.toBe(
      copy.titleEn,
    );
    expect(copy.bodyAr, `${kind} body is not translated`).not.toBe(copy.bodyEn);
  });

  it('never shows a reminder passenger as "null", in either language', () => {
    // The passenger name, coach and seat columns are all nullable.
    const copy = renderTripReminderInboxCopy(
      {
        bookingReference: 'K7MQ2X',
        trainNumber: 916,
        originStation: STATIONS.boarding,
        destinationStation: STATIONS.alighting,
        departureAt: new Date('2099-01-10T10:30:00.000Z'),
        passengers: [
          { passengerName: null, coachNumber: null, seatNumber: null },
          { passengerName: 'Omar Khaled', coachNumber: 5, seatNumber: '44' },
        ],
        leadHours: 24,
      },
      'en',
    );

    for (const [field, value] of storedFields(copy)) {
      expect(value, `${field} leaks a missing value`).not.toMatch(
        /null|undefined|NaN/,
      );
    }
    // Unknown parts read as a dash, and a known passenger still reads normally.
    expect(copy.bodyEn).toContain('—');
    expect(copy.bodyAr).toContain('—');
    expect(copy.bodyEn).toContain('Omar Khaled');
  });

  it.each(NOTIFICATION_KINDS)('%s keeps a lock screen public', (kind) => {
    const copy = COPY_BY_KIND[kind]('en');
    const all = storedFields(copy)
      .map(([, value]) => value)
      .join(' ');

    // No QR payload, no national ID, no share token (BR-53).
    expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}/);
    expect(all).not.toMatch(/\b\d{14}\b/);
    expect(all).not.toMatch(/signature-/);
  });
});
