import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export const REFUND_COMPLETED_EVENT_TYPE = EVENT_TYPES.refundCompleted;

export const REFUND_COMPLETED_VERSION = 1;

export type RefundScope = 'ticket' | 'booking';

/**
 * Why a refund exists. `ticket_cancellation` and `booking_refund` are
 * payment's own names, and `ticket_cancellation` is the stored default of
 * `refund.source`, so they belong here rather than being translated at the
 * edge: the column would have to be migrated to drop them.
 */
export type RefundSource =
  | 'traveller_cancellation'
  | 'ticket_cancellation'
  | 'trip_cancellation'
  | 'booking_refund'
  | 'late_payment';

export interface RefundCompletedPayloadV1 {
  refundId: string;
  attemptId: string | null;
  attemptNumber: number;
  scope: RefundScope;
  ticketId: string | null;
  bookingReference: string;
  accountId: string;
  amountPiastres: number;
  refundedAtCairoDate: string;
  reconciled: boolean;
  source?: RefundSource;
}

export const REFUND_COMPLETED_PAYLOAD_KEYS = [
  'refundId',
  'attemptId',
  'attemptNumber',
  'scope',
  'ticketId',
  'bookingReference',
  'accountId',
  'amountPiastres',
  'refundedAtCairoDate',
  'reconciled',
] as const satisfies readonly (keyof RefundCompletedPayloadV1)[];

export type RefundCompletedEvent = EventEnvelope<
  typeof REFUND_COMPLETED_EVENT_TYPE,
  RefundCompletedPayloadV1
>;