import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export type SagaSweepTargetType = 'booking_draft' | 'trip_cancellation_run';
export type SagaSweepAction =
  | 'resumed'
  | 'compensated'
  | 'parked'
  | 'unparked';

export interface BookingSagaSweptPayloadV1 {
  sweepRunId: string;
  targetType: SagaSweepTargetType;
  targetId: string;
  action: SagaSweepAction;
  flowStateBefore: string;
  flowStateAfter: string;
  sagaStepBefore?: string | null;
  sagaStepAfter?: string | null;
  reason: string;
  attempts: number;
  actorType: 'job' | 'operator';
  actorAccountId?: string | null;
  occurredAt: string;
}

export const BOOKING_SAGA_SWEPT_EVENT_TYPE = EVENT_TYPES.bookingSagaSwept;
export const BOOKING_SAGA_SWEPT_VERSION = 1;
export const BOOKING_SAGA_SWEPT_PAYLOAD_KEYS = [
  'sweepRunId',
  'targetType',
  'targetId',
  'action',
  'flowStateBefore',
  'flowStateAfter',
  'reason',
  'attempts',
  'actorType',
  'occurredAt',
] as const;

export type BookingSagaSweptEvent = EventEnvelope<
  typeof BOOKING_SAGA_SWEPT_EVENT_TYPE,
  BookingSagaSweptPayloadV1
>;
