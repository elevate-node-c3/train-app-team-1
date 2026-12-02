import { formatTicketDate, formatTicketFare } from '@app/common';
import {
  REASON_TRIP_CANCELLED_BY_ENR,
  type BookingRefundedPayloadV1,
  type BookingSeatsChangedPayloadV1,
  type RefundCompletedPayloadV1,
  type SupportedLanguage,
  type TicketCancelledPayloadV1,
} from '@app/contracts';

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

/** The facts, not prose composed from codes: this is the edge for this copy. */
export function renderSeatsChangedEmail(
  payload: Pick<BookingSeatsChangedPayloadV1, 'bookingReference' | 'seats'>,
): EmailContent {
  const lines = payload.seats.map(
    (seat) => `Coach ${seat.coachNumber}, seat ${seat.seatNumber}`,
  );
  const text = [
    `Your seats for booking ${payload.bookingReference} changed.`,
    'Your new seats:',
    ...lines,
  ].join('\n');
  const html = `
    <div dir="ltr">
      <p>Your seats for booking <strong>${escapeHtml(payload.bookingReference)}</strong> changed.</p>
      <p>Your new seats:</p>
      <ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
    </div>
  `;
  return { subject: 'Your seats have changed', text, html };
}

const BOOKING_REFUNDED_COPY: Readonly<
  Record<
    SupportedLanguage,
    {
      subject: string;
      intro: (code: string) => string;
      introHtml: (code: string) => string;
      refundedPrefix: string;
      refundedSuffix: string;
    }
  >
> = {
  en: {
    subject: 'Your booking was refunded in full',
    intro: (code) => `Booking ${code} could not be confirmed.`,
    introHtml: (code) =>
      `Booking <strong>${escapeHtml(code)}</strong> could not be confirmed.`,
    refundedPrefix: 'You have been refunded',
    refundedSuffix: 'in full.',
  },
  ar: {
    subject: 'تم استرداد مبلغ الحجز بالكامل',
    intro: (code) => `تعذر تأكيد الحجز ${code}.`,
    introHtml: (code) =>
      `تعذر تأكيد الحجز <strong>${escapeHtml(code)}</strong>.`,
    refundedPrefix: 'تم استرداد مبلغ',
    refundedSuffix: 'بالكامل.',
  },
};

export function renderBookingRefundedEmail(
  payload: Pick<
    BookingRefundedPayloadV1,
    'bookingReference' | 'amountPiastres'
  > & { reasonKey?: string },
  language: SupportedLanguage,
): EmailContent {
  if (payload.reasonKey === REASON_TRIP_CANCELLED_BY_ENR) {
    const amount = formatTicketFare(payload.amountPiastres, language);
    const subject =
      language === 'ar'
        ? 'تم إلغاء الرحلة واسترداد مبلغ الحجز بالكامل'
        : 'Train cancelled — your payment was refunded in full';
    const intro =
      language === 'ar'
        ? `تم إلغاء القطار للحجز ${payload.bookingReference} من قِبل هيئة السكة الحديد، وتمت إعادة المبلغ بالكامل (${amount}، شاملاً رسوم الحجز).`
        : `The train for booking ${payload.bookingReference} was cancelled by ENR. Your full payment (${amount}, including booking fee) has been refunded.`;
    const dir = language === 'ar' ? 'rtl' : 'ltr';
    const align = language === 'ar' ? 'right' : 'left';
    const html = `
      <div dir="${dir}" lang="${language}" style="text-align:${align};font-family:Arial,Tahoma,sans-serif">
        <p>${escapeHtml(intro)}</p>
      </div>
    `;
    return { subject, text: intro, html };
  }
  const copy = BOOKING_REFUNDED_COPY[language];
  const amount = formatTicketFare(payload.amountPiastres, language);
  const intro = copy.intro(payload.bookingReference);
  const refunded = `${copy.refundedPrefix} ${amount} ${copy.refundedSuffix}`;
  const text = [intro, refunded].join('\n');
  const dir = language === 'ar' ? 'rtl' : 'ltr';
  const align = language === 'ar' ? 'right' : 'left';
  const html = `
    <div dir="${dir}" lang="${language}" style="text-align:${align};font-family:Arial,Tahoma,sans-serif">
      <p>${copy.introHtml(payload.bookingReference)}</p>
      <p>${escapeHtml(copy.refundedPrefix)} <strong>${escapeHtml(amount)}</strong> ${escapeHtml(copy.refundedSuffix)}</p>
    </div>
  `;
  return { subject: copy.subject, text, html };
}

const REFUND_COMPLETED_COPY: Readonly<
  Record<
    SupportedLanguage,
    {
      subject: (code: string) => string;
      intro: (code: string, amount: string) => string;
      bookingReference: string;
      ticketReference: string;
      amount: string;
      refundDate: string;
      bankNote: string;
    }
  >
> = {
  en: {
    subject: (code) => `Your refund for booking ${code} is confirmed`,
    intro: (code, amount) =>
      `Stripe has confirmed your refund of ${amount} for booking ${code}.`,
    bookingReference: 'Booking reference',
    ticketReference: 'Ticket reference',
    amount: 'Refund amount',
    refundDate: 'Refund date',
    bankNote:
      'Your bank may take some time to show the refund on your statement.',
  },
  ar: {
    subject: (code) => `تأكيد استرداد مبلغ الحجز ${code}`,
    intro: (code, amount) => `أكد Stripe استرداد مبلغ ${amount} للحجز ${code}.`,
    bookingReference: 'رقم الحجز',
    ticketReference: 'مرجع التذكرة',
    amount: 'المبلغ المسترد',
    refundDate: 'تاريخ الاسترداد',
    bankNote: 'قد يستغرق ظهور المبلغ المسترد في حسابك البنكي بعض الوقت.',
  },
};

export function renderRefundCompletedEmail(
  payload: Pick<
    RefundCompletedPayloadV1,
    'bookingReference' | 'ticketId' | 'amountPiastres' | 'refundedAtCairoDate'
  >,
  language: SupportedLanguage,
): EmailContent {
  const copy = REFUND_COMPLETED_COPY[language];
  const amount = formatTicketFare(payload.amountPiastres, language);
  const refundDate = formatTicketDate(payload.refundedAtCairoDate, language);
  const rows: [string, string][] = [
    [copy.bookingReference, payload.bookingReference],
    [copy.amount, amount],
    [copy.refundDate, refundDate],
  ];
  if (payload.ticketId) {
    rows.splice(1, 0, [copy.ticketReference, payload.ticketId]);
  }

  const intro = copy.intro(payload.bookingReference, amount);
  const text = [
    intro,
    '',
    ...rows.map(([label, value]) => `${label}: ${value}`),
    '',
    copy.bankNote,
  ].join('\n');
  const dir = language === 'ar' ? 'rtl' : 'ltr';
  const align = language === 'ar' ? 'right' : 'left';
  const html = `
    <div dir="${dir}" lang="${language}" style="text-align:${align};font-family:Arial,Tahoma,sans-serif">
      <p>${escapeHtml(intro)}</p>
      <table style="border-collapse:collapse;text-align:${align}">
        ${rows
          .map(
            ([label, value]) =>
              `<tr><td style="color:#5f6b76;padding:2px 12px 2px 0">${escapeHtml(label)}</td><td style="padding:2px 12px 2px 0"><strong>${escapeHtml(value)}</strong></td></tr>`,
          )
          .join('')}
      </table>
      <p style="color:#5f6b76">${escapeHtml(copy.bankNote)}</p>
    </div>
  `;
  return { subject: copy.subject(payload.bookingReference), text, html };
}

const TICKET_CANCELLED_COPY: Readonly<
  Record<
    SupportedLanguage,
    {
      subject: (code: string) => string;
      intro: (code: string) => string;
      seat: string;
      coach: string;
      seatLabel: string;
      refundLabel: string;
      refundCurrency: string;
    }
  >
> = {
  en: {
    subject: (code) => `Your ticket for booking ${code} was cancelled`,
    intro: (code) =>
      `Your ticket for booking ${code} has been cancelled and a refund has been requested.`,
    seat: 'Seat',
    coach: 'Coach',
    seatLabel: 'seat',
    refundLabel: 'Refund requested',
    refundCurrency: 'EGP',
  },
  ar: {
    // The Arabic wording names no booking code, unlike the English.
    subject: (_code) => 'تأكيد إلغاء التذكرة',
    intro: (_code) =>
      'تم إلغاء تذكرتك بنجاح. تجد أدناه تفاصيل التذكرة ومبلغ الاسترداد المطلوب.',
    seat: 'رقم المقعد',
    coach: 'رقم العربة',
    seatLabel: 'رقم المقعد',
    refundLabel: 'مبلغ الاسترداد المطلوب',
    refundCurrency: 'جنيه مصري',
  },
};

export function renderTicketCancelledEmail(
  payload: TicketCancelledPayloadV1,
  language: SupportedLanguage,
): EmailContent {
  const amountEgp = (payload.refundPiastres / 100).toFixed(2);
  const copy = TICKET_CANCELLED_COPY[language];
  const seatLine =
    language === 'ar'
      ? `${copy.coach}: ${payload.coachNumber}، ${copy.seatLabel}: ${payload.seatNumber}`
      : `${copy.seat}: ${copy.coach} ${payload.coachNumber}, ${copy.seatLabel} ${payload.seatNumber}`;
  const refundText = `${copy.refundLabel}: ${amountEgp} ${copy.refundCurrency}`;
  const text = [
    copy.intro(payload.bookingReference),
    '',
    seatLine,
    refundText,
  ].join('\n');
  const html = `
    <div dir="${language === 'ar' ? 'rtl' : 'ltr'}" lang="${language}" style="text-align:${language === 'ar' ? 'right' : 'left'};font-family:Arial,Tahoma,sans-serif">
      <p>${escapeHtml(copy.intro(payload.bookingReference))}</p>
      <p>${escapeHtml(seatLine)}</p>
      <p>${escapeHtml(copy.refundLabel)}: <strong>${escapeHtml(amountEgp)} ${escapeHtml(copy.refundCurrency)}</strong></p>
    </div>
  `;
  return { subject: copy.subject(payload.bookingReference), text, html };
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
