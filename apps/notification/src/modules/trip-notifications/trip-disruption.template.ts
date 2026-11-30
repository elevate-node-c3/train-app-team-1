import { formatTicketFare } from '@app/common';
import type {
  BookingAffectedByDelayPayloadV1,
  SupportedLanguage,
  TripCancellationBookingVoidedPayloadV1,
} from '@app/contracts';
import type { EmailContent } from '../booking-outcomes/booking-outcome.template.js';

export interface BilingualNotificationCopy {
  titleEn: string;
  titleAr: string;
  bodyEn: string;
  bodyAr: string;
  email: EmailContent;
  pushTitle: string;
  pushBody: string;
}

export function renderTripCancellationBookingCopy(
  payload: TripCancellationBookingVoidedPayloadV1,
  language: SupportedLanguage,
): BilingualNotificationCopy {
  const ticketList = payload.tickets
    .map(
      (t) =>
        `${t.ticketNumber} (${t.passengerName}: ${formatTicketFare(t.refundPiastres, 'en')})`,
    )
    .join(', ');
  const ticketListAr = payload.tickets
    .map(
      (t) =>
        `${t.ticketNumber} (${t.passengerName}: ${formatTicketFare(t.refundPiastres, 'ar')})`,
    )
    .join('، ');

  const totalEn = formatTicketFare(payload.totalRefundPiastres, 'en');
  const totalAr = formatTicketFare(payload.totalRefundPiastres, 'ar');

  const roundTripNoteEn =
    payload.isRoundTrip && payload.otherLegValid
      ? ' Your return/other leg remains valid and can still be cancelled under standard cancellation tiers.'
      : '';
  const roundTripNoteAr =
    payload.isRoundTrip && payload.otherLegValid
      ? ' تذكرتك في الاتجاه الآخر ما زالت سارية ويمكن إلغاؤها وفق شرائح الإلغاء المعتادة.'
      : '';

  const titleEn = `Train ${payload.trainNumber} cancelled — full refund issued`;
  const titleAr = `تم إلغاء القطار ${payload.trainNumber} — استرداد كامل`;

  const bodyEn = `Train ${payload.trainNumber} on ${payload.serviceDate} (booking ${payload.bookingCode}) was cancelled by ENR (${payload.reason}). Affected tickets: ${ticketList}. Full refund: ${totalEn} (including booking fee share).${roundTripNoteEn}`;
  const bodyAr = `تم إلغاء القطار ${payload.trainNumber} بتاريخ ${payload.serviceDate} (حجز ${payload.bookingCode}) من قِبل هيئة السكة الحديد (${payload.reason}). التذاكر المتأثرة: ${ticketListAr}. إجمالي الاسترداد الكامل: ${totalAr} (شاملاً حصة رسوم الحجز).${roundTripNoteAr}`;

  const subject = language === 'ar' ? titleAr : titleEn;
  const text = language === 'ar' ? bodyAr : bodyEn;
  const dir = language === 'ar' ? 'rtl' : 'ltr';
  const align = language === 'ar' ? 'right' : 'left';
  const lines = payload.tickets.map((t) =>
    language === 'ar'
      ? `<li>${escapeHtml(t.ticketNumber)} — ${escapeHtml(t.passengerName)} — ${escapeHtml(formatTicketFare(t.refundPiastres, 'ar'))}</li>`
      : `<li>${escapeHtml(t.ticketNumber)} — ${escapeHtml(t.passengerName)} — ${escapeHtml(formatTicketFare(t.refundPiastres, 'en'))}</li>`,
  );

  const html = `
    <div dir="${dir}" lang="${language}" style="text-align:${align};font-family:Arial,Tahoma,sans-serif">
      <h2>${escapeHtml(subject)}</h2>
      <p>${escapeHtml(text)}</p>
      <ul>${lines.join('')}</ul>
    </div>
  `;

  return {
    titleEn,
    titleAr,
    bodyEn,
    bodyAr,
    email: { subject, text, html },
    pushTitle: subject,
    pushBody: text,
  };
}

export function renderTripDelayBookingCopy(
  payload: BookingAffectedByDelayPayloadV1,
  language: SupportedLanguage,
): BilingualNotificationCopy {
  const freeOpen = payload.tickets.some((t) => t.freeCancellationOpen);
  const first = payload.tickets[0];
  const newTimeEn = first
    ? `${first.effectiveBoarding.localDate} ${first.effectiveBoarding.localTime} (from ${first.scheduledBoarding.localTime})`
    : '';
  const newTimeAr = first
    ? `${first.effectiveBoarding.localDate} ${first.effectiveBoarding.localTime} (بدلاً من ${first.scheduledBoarding.localTime})`
    : '';

  const freeNoteEn = freeOpen
    ? ' Free cancellation (100% fare refund) is now open until the new departure time.'
    : ' Standard cancellation tiers apply to your updated departure time.';
  const freeNoteAr = freeOpen
    ? ' الإلغاء المجاني (استرداد 100% من قيمة التذكرة) متاح الآن حتى موعد المغادرة الجديد.'
    : ' تنطبق شرائح الإلغاء المعتادة وفق موعد المغادرة المحدّث.';

  const ticketNums = payload.tickets.map((t) => t.ticketNumber).join(', ');
  const titleEn = `Train ${payload.trainNumber} delayed (+${payload.deltaMinutes} min)`;
  const titleAr = `تأخير القطار ${payload.trainNumber} (+${payload.deltaMinutes} دقيقة)`;

  const bodyEn = `Train ${payload.trainNumber} on ${payload.serviceDate} (booking ${payload.bookingCode}, tickets ${ticketNums}) has updated times: ${newTimeEn}. Reason: ${payload.reason}.${freeNoteEn}`;
  const bodyAr = `تم تحديث مواعيد القطار ${payload.trainNumber} بتاريخ ${payload.serviceDate} (حجز ${payload.bookingCode}، التذاكر ${ticketNums}): ${newTimeAr}. السبب: ${payload.reason}.${freeNoteAr}`;

  const subject = language === 'ar' ? titleAr : titleEn;
  const text = language === 'ar' ? bodyAr : bodyEn;
  const dir = language === 'ar' ? 'rtl' : 'ltr';
  const align = language === 'ar' ? 'right' : 'left';
  const rows = payload.tickets.map((t) =>
    language === 'ar'
      ? `<li>${escapeHtml(t.ticketNumber)}: المغادرة ${escapeHtml(t.effectiveBoarding.localTime)} (+${t.boardingDelayMinutes} د) — الوصول ${escapeHtml(t.effectiveAlighting.localTime)} (+${t.alightingDelayMinutes} د)</li>`
      : `<li>${escapeHtml(t.ticketNumber)}: depart ${escapeHtml(t.effectiveBoarding.localTime)} (+${t.boardingDelayMinutes}m), arrive ${escapeHtml(t.effectiveAlighting.localTime)} (+${t.alightingDelayMinutes}m)</li>`,
  );

  const html = `
    <div dir="${dir}" lang="${language}" style="text-align:${align};font-family:Arial,Tahoma,sans-serif">
      <h2>${escapeHtml(subject)}</h2>
      <p>${escapeHtml(text)}</p>
      <ul>${rows.join('')}</ul>
    </div>
  `;

  return {
    titleEn,
    titleAr,
    bodyEn,
    bodyAr,
    email: { subject, text, html },
    pushTitle: subject,
    pushBody: text,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

