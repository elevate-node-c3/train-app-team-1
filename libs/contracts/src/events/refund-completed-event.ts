import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export const REFUND_COMPLETED_EVENT_TYPE = EVENT_TYPES.refundCompleted;

export const REFUND_COMPLETED_VERSION = 1;

export type RefundScope = 'ticket' | 'booking';

export type RefundSource =
  | 'traveller_cancellation'
  | 'trip_cancellation'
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