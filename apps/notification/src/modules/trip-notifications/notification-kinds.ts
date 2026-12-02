/**
 * Every kind the inbox and the push log may hold.
 *
 * Verification and reset codes are absent on purpose (BR-03, BR-53): they go
 * by email only, and the CHECK constraint built from this list is what makes
 * storing one impossible rather than merely discouraged. A spec fails if the
 * SQL list and this one drift.
 */
export const NOTIFICATION_KINDS = [
  // TA-112
  'TRIP_CANCELLED',
  'TRIP_DELAYED',
  'TRIP_CANCELLED_MID_PAYMENT_REFUNDED',
  // TA-113: BR-53's remaining kinds
  'BOOKING_CONFIRMED',
  'TICKET_CANCELLED',
  'REFUND_COMPLETED',
  'TRIP_REMINDER_24H',
  'TRIP_REMINDER_2H',
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export function isNotificationKind(value: string): value is NotificationKind {
  return (NOTIFICATION_KINDS as readonly string[]).includes(value);
}
