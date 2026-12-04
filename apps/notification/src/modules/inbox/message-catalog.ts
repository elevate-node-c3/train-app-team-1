import type { TravellerNotificationPayloadV1 } from '@app/contracts';

export type NotificationMessageCode =
  | 'booking_confirmed'
  | 'ticket_cancelled'
  | 'refund_completed'
  | 'trip_delayed'
  | 'trip_cancelled'
  | 'trip_reminder';

type Language = 'ar' | 'en';
type MessageCopy = {
  title: string;
  body(parameters: TravellerNotificationPayloadV1): string;
};

const MESSAGES = {
  booking_confirmed: {
    en: {
      title: 'Booking confirmed',
      body: (p) => `Your booking ${p.bookingReference ?? ''} is confirmed.`,
    },
    ar: {
      title: 'تم تأكيد الحجز',
      body: (p) => `تم تأكيد حجزك ${p.bookingReference ?? ''}.`,
    },
  },
  ticket_cancelled: {
    en: {
      title: 'Ticket cancelled',
      body: (p) => `Ticket ${p.ticketId ?? ''} has been cancelled.`,
    },
    ar: {
      title: 'تم إلغاء التذكرة',
      body: (p) => `تم إلغاء التذكرة ${p.ticketId ?? ''}.`,
    },
  },
  refund_completed: {
    en: {
      title: 'Refund completed',
      body: (p) =>
        `Your refund${p.refundAmount ? ` of ${p.refundAmount}` : ''} for booking ${p.bookingReference ?? ''} is complete.`,
    },
    ar: {
      title: 'اكتمل رد المبلغ',
      body: (p) =>
        `اكتمل رد المبلغ${p.refundAmount ? ` بقيمة ${p.refundAmount}` : ''} للحجز ${p.bookingReference ?? ''}.`,
    },
  },
  trip_delayed: {
    en: {
      title: 'Trip delayed',
      body: (p) =>
        `Your trip${p.trainNumber ? ` ${p.trainNumber}` : ''} is delayed${p.delayMinutes ? ` by ${p.delayMinutes} minutes` : ''}.`,
    },
    ar: {
      title: 'تأخر موعد الرحلة',
      body: (p) =>
        `تأخرت رحلتك${p.trainNumber ? ` رقم ${p.trainNumber}` : ''}${p.delayMinutes ? ` لمدة ${p.delayMinutes} دقيقة` : ''}.`,
    },
  },
  trip_cancelled: {
    en: {
      title: 'Trip cancelled',
      body: (p) =>
        `Your trip${p.trainNumber ? ` ${p.trainNumber}` : ''} has been cancelled.`,
    },
    ar: {
      title: 'تم إلغاء الرحلة',
      body: (p) =>
        `تم إلغاء رحلتك${p.trainNumber ? ` رقم ${p.trainNumber}` : ''}.`,
    },
  },
  trip_reminder: {
    en: {
      title: 'Upcoming trip',
      body: (p) =>
        `Your trip${p.trainNumber ? ` ${p.trainNumber}` : ''} is in ${p.reminderHours ?? 24} hours.`,
    },
    ar: {
      title: 'تذكير برحلتك القادمة',
      body: (p) =>
        `موعد رحلتك${p.trainNumber ? ` رقم ${p.trainNumber}` : ''} بعد ${p.reminderHours ?? 24} ساعة.`,
    },
  },
} satisfies Record<
  NotificationMessageCode,
  Record<Language, MessageCopy>
>;

export const NOTIFICATION_MESSAGE_CODES = Object.keys(
  MESSAGES,
) as NotificationMessageCode[];

export function renderNotificationMessage(
  code: string,
  parameters: TravellerNotificationPayloadV1,
  language: string,
): { title: string; body: string } {
  if (!Object.hasOwn(MESSAGES, code)) {
    throw new Error(`Missing notification template for message code '${code}'`);
  }
  const copy = MESSAGES[code as NotificationMessageCode][
    language === 'en' ? 'en' : 'ar'
  ];
  const isEnglish = language === 'en';
  const origin = parameters.originStation?.[isEnglish ? 'nameEn' : 'nameAr'];
  const destination =
    parameters.destinationStation?.[isEnglish ? 'nameEn' : 'nameAr'];
  const travelClass = parameters.className?.[isEnglish ? 'nameEn' : 'nameAr'];
  const context = [
    origin && destination
      ? isEnglish
        ? `From ${origin} to ${destination}`
        : `من ${origin} إلى ${destination}`
      : '',
    travelClass
      ? isEnglish
        ? `Class: ${travelClass}`
        : `الدرجة: ${travelClass}`
      : '',
  ].filter(Boolean);
  return {
    title: copy.title,
    body: [copy.body(parameters), ...context].join(isEnglish ? ' · ' : '، '),
  };
}

export function messageCodeForEvent(
  eventType: string,
): NotificationMessageCode | null {
  switch (eventType) {
    case 'booking.confirmed':
      return 'booking_confirmed';
    case 'ticket.cancelled':
      return 'ticket_cancelled';
    case 'payment.refund.completed':
      return 'refund_completed';
    case 'catalog.trip.delayed':
      return 'trip_delayed';
    case 'catalog.trip.cancelled':
      return 'trip_cancelled';
    case 'notification.trip-reminder.due':
      return 'trip_reminder';
    default:
      return null;
  }
}

export function copySafeNotificationParameters(
  input: Record<string, unknown>,
): TravellerNotificationPayloadV1 {
  const result: TravellerNotificationPayloadV1 = {
    accountId: requiredString(input, 'accountId'),
  };
  for (const key of [
    'bookingReference',
    'ticketId',
    'departureAt',
    'refundAmount',
  ] as const) {
    if (typeof input[key] === 'string') result[key] = input[key];
  }
  if (typeof input.trainNumber === 'number' && Number.isFinite(input.trainNumber)) {
    result.trainNumber = input.trainNumber;
  }
  if (typeof input.delayMinutes === 'number' && Number.isFinite(input.delayMinutes)) {
    result.delayMinutes = input.delayMinutes;
  }
  if (input.reminderHours === 2 || input.reminderHours === 24) {
    result.reminderHours = input.reminderHours;
  }
  for (const key of [
    'originStation',
    'destinationStation',
    'className',
  ] as const) {
    const value = input[key];
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as Record<string, unknown>).nameEn === 'string' &&
      typeof (value as Record<string, unknown>).nameAr === 'string'
    ) {
      result[key] = {
        nameEn: (value as { nameEn: string }).nameEn,
        nameAr: (value as { nameAr: string }).nameAr,
      };
    }
  }
  return result;
}

function requiredString(
  record: Record<string, unknown>,
  key: string,
): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Notification event requires '${key}'`);
  }
  return value;
}
