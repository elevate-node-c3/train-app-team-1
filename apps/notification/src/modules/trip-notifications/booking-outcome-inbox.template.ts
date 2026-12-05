import { formatTicketDate, formatTicketFare } from '@app/common';
import type { SupportedLanguage } from '@app/contracts';

/**
 * Inbox and push copy for BR-53's booking and payment kinds, in both
 * languages. The email bodies for these three already exist (TA-107/TA-108's
 * templates) and are untouched; this is only the inbox entry and the push.
 *
 * Both languages are stored, like TA-112's disruption copy, so an entry
 * renders in whichever language the reader asks for rather than the one it was
 * sent in. The push itself goes out in the account's language.
 *
 * A lock screen is public, so nothing here carries a National ID, a full phone
 * number, a QR payload or a share link.
 */
export interface InboxPushCopy {
  titleEn: string;
  titleAr: string;
  bodyEn: string;
  bodyAr: string;
  pushTitle: string;
  pushBody: string;
}

function pick(
  copy: { en: { title: string; body: string }; ar: { title: string; body: string } },
  language: SupportedLanguage,
): InboxPushCopy {
  const push = language === 'ar' ? copy.ar : copy.en;
  return {
    titleEn: copy.en.title,
    titleAr: copy.ar.title,
    bodyEn: copy.en.body,
    bodyAr: copy.ar.body,
    pushTitle: push.title,
    pushBody: push.body,
  };
}

export function renderBookingConfirmedInboxCopy(
  input: {
    bookingCode: string;
    originStation: { en: string; ar: string };
    destinationStation: { en: string; ar: string };
    departureLocalDate: string;
    ticketCount: number;
  },
  language: SupportedLanguage,
): InboxPushCopy {
  const dateEn = formatTicketDate(input.departureLocalDate, 'en');
  const dateAr = formatTicketDate(input.departureLocalDate, 'ar');
  const tickets = input.ticketCount;

  return pick(
    {
      en: {
        title: 'Your booking is confirmed',
        body: `Booking ${input.bookingCode} from ${input.originStation.en} to ${input.destinationStation.en} on ${dateEn} is confirmed. ${tickets === 1 ? 'Your ticket is' : `All ${tickets} tickets are`} ready.`,
      },
      ar: {
        title: 'تم تأكيد حجزك',
        body: `تم تأكيد الحجز ${input.bookingCode} من ${input.originStation.ar} إلى ${input.destinationStation.ar} بتاريخ ${dateAr}. ${tickets === 1 ? 'تذكرتك جاهزة.' : `تذاكرك (${tickets}) جاهزة.`}`,
      },
    },
    language,
  );
}

export function renderTicketCancelledInboxCopy(
  input: { bookingReference: string; refundPiastres: number },
  language: SupportedLanguage,
): InboxPushCopy {
  return pick(
    {
      en: {
        title: 'Your ticket was cancelled',
        body: `Your ticket for booking ${input.bookingReference} was cancelled. A refund of ${formatTicketFare(input.refundPiastres, 'en')} has been requested.`,
      },
      ar: {
        title: 'تم إلغاء تذكرتك',
        body: `تم إلغاء تذكرتك للحجز ${input.bookingReference}. تم طلب استرداد مبلغ ${formatTicketFare(input.refundPiastres, 'ar')}.`,
      },
    },
    language,
  );
}

export function renderRefundCompletedInboxCopy(
  input: {
    bookingReference: string;
    amountPiastres: number;
    refundedAtCairoDate: string;
  },
  language: SupportedLanguage,
): InboxPushCopy {
  return pick(
    {
      en: {
        title: 'Your refund is complete',
        body: `Your refund of ${formatTicketFare(input.amountPiastres, 'en')} for booking ${input.bookingReference} was completed on ${formatTicketDate(input.refundedAtCairoDate, 'en')}. Your bank may take a few days to show it.`,
      },
      ar: {
        title: 'تم استرداد مبلغك',
        body: `تم استرداد مبلغ ${formatTicketFare(input.amountPiastres, 'ar')} للحجز ${input.bookingReference} بتاريخ ${formatTicketDate(input.refundedAtCairoDate, 'ar')}. قد يستغرق ظهوره في حسابك البنكي بضعة أيام.`,
      },
    },
    language,
  );
}

export function renderTripReminderInboxCopy(
  input: {
    bookingReference: string;
    trainNumber: number;
    originStation: { en: string; ar: string };
    destinationStation: { en: string; ar: string };
    departureAt: Date;
    // Nullable, as the columns are: a ticket can reach a reminder before its
    // passenger name or seat is known. Rendered as a dash, never as "null".
    passengers: Array<{
      passengerName: string | null;
      coachNumber: number | null;
      seatNumber: string | null;
    }>;
    leadHours: 24 | 2;
  },
  language: SupportedLanguage,
): InboxPushCopy {
  const dateEn = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(input.departureAt);
  const dateAr = new Intl.DateTimeFormat('ar-EG', {
    timeZone: 'Africa/Cairo',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(input.departureAt);
  const timeEn = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(input.departureAt);
  const timeAr = new Intl.DateTimeFormat('ar-EG', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(input.departureAt);
  const shown = (value: string | number | null): string =>
    value === null ? '—' : String(value);
  const passengersEn = input.passengers
    .map(
      (passenger) =>
        `${shown(passenger.passengerName)} (Coach ${shown(passenger.coachNumber)}, Seat ${shown(passenger.seatNumber)})`,
    )
    .join(', ');
  const passengersAr = input.passengers
    .map(
      (passenger) =>
        `${shown(passenger.passengerName)} (العربة ${shown(passenger.coachNumber)}، المقعد ${shown(passenger.seatNumber)})`,
    )
    .join('، ');

  return pick(
    {
      en: {
        title:
          input.leadHours === 24
            ? 'Your trip is tomorrow'
            : 'Your trip departs in 2 hours',
        body: `Train ${input.trainNumber} from ${input.originStation.en} to ${input.destinationStation.en} departs on ${dateEn} at ${timeEn}. Passengers: ${passengersEn}. Booking ${input.bookingReference}.`,
      },
      ar: {
        title:
          input.leadHours === 24 ? 'رحلتك غدًا' : 'رحلتك تنطلق بعد ساعتين',
        body: `القطار ${input.trainNumber} من ${input.originStation.ar} إلى ${input.destinationStation.ar} ينطلق بتاريخ ${dateAr} في ${timeAr}. الركاب: ${passengersAr}. الحجز ${input.bookingReference}.`,
      },
    },
    language,
  );
}
