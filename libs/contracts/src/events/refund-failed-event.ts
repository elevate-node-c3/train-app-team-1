import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';
import type {
  RefundScope,
  RefundSource,
} from './refund-completed-event.js';

export const REFUND_FAILED_EVENT_TYPE = EVENT_TYPES.refundFailed;

export const REFUND_FAILED_VERSION = 1;

export interface RefundFailedPayloadV1 {
  refundId: string;
  attemptId: string | null;
  attemptNumber: number;
  scope: RefundScope;
  ticketId: string | null;
  bookingReference: string;
  accountId: string;
  amountPiastres: number;
  failureCode: string;
  failureMessage: string;
  retryable: boolean;
  source?: RefundSource;
}

export const REFUND_FAILED_PAYLOAD_KEYS = [
  'refundId',
  'attemptId',
  'attemptNumber',
  'scope',
  'ticketId',
  'bookingReference',
  'accountId',
  'amountPiastres',
  'failureCode',
  'failureMessage',
  'retryable',
] as const satisfies readonly (keyof RefundFailedPayloadV1)[];

export type RefundFailedEvent = EventEnvelope<
  typeof REFUND_FAILED_EVENT_TYPE,
  RefundFailedPayloadV1
>;