import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export const REFUND_COMPLETED_EVENT_TYPE = EVENT_TYPES.refundCompleted;

export const REFUND_COMPLETED_VERSION = 1;

export type RefundScope = 'ticket' | 'booking';

/**
 * Why a refund exists, in payment's own words: these are the values it writes,
 * and `ticket_cancellation` is the stored default of `refund.source`. Nothing
 * is added here speculatively -- a value no producer writes is a branch no
 * consumer can ever reach.
 */
export type RefundSource =
  | 'ticket_cancellation'
  | 'trip_cancellation'
  | 'booking_refund';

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
  'source',
] as const satisfies readonly (keyof RefundCompletedPayloadV1)[];

export type RefundCompletedEvent = EventEnvelope<
  typeof REFUND_COMPLETED_EVENT_TYPE,
  RefundCompletedPayloadV1
>;