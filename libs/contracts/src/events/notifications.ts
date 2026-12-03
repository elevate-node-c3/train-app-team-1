import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export interface NotificationAccountDetailsPayloadV1 {
  accountId: string;
  email: string;
  language: 'ar' | 'en';
}

export const ACCOUNT_DETAILS_CHANGED_EVENT_TYPE =
  EVENT_TYPES.accountDetailsChanged;
export const ACCOUNT_DETAILS_CHANGED_VERSION = 1;

export interface TravellerNotificationPayloadV1 {
  accountId: string;
  bookingReference?: string;
  ticketId?: string;
  trainNumber?: number;
  originStation?: { nameEn: string; nameAr: string };
  destinationStation?: { nameEn: string; nameAr: string };
  className?: { nameEn: string; nameAr: string };
  departureAt?: string;
  delayMinutes?: number;
  refundAmount?: string;
  reminderHours?: 2 | 24;
}

export const BOOKING_CONFIRMED_EVENT_TYPE = EVENT_TYPES.bookingConfirmed;
export const TICKET_CANCELLED_EVENT_TYPE = EVENT_TYPES.ticketCancelled;
export const REFUND_COMPLETED_EVENT_TYPE = EVENT_TYPES.refundCompleted;
export const TRIP_DELAYED_EVENT_TYPE = EVENT_TYPES.tripDelayed;
export const TRIP_CANCELLED_EVENT_TYPE = EVENT_TYPES.tripCancelled;
export const TRIP_REMINDER_DUE_EVENT_TYPE = EVENT_TYPES.tripReminderDue;
export const TRAVELLER_NOTIFICATION_VERSION = 1;

export type TravellerNotificationEvent = EventEnvelope<
  | typeof BOOKING_CONFIRMED_EVENT_TYPE
  | typeof TICKET_CANCELLED_EVENT_TYPE
  | typeof REFUND_COMPLETED_EVENT_TYPE
  | typeof TRIP_DELAYED_EVENT_TYPE
  | typeof TRIP_CANCELLED_EVENT_TYPE
  | typeof TRIP_REMINDER_DUE_EVENT_TYPE,
  TravellerNotificationPayloadV1
>;
