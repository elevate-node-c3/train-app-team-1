import type { EventEnvelope } from './event-envelope.js';
import { EVENT_TYPES } from './event-types.js';

export interface DeadLetterReplayedPayloadV1 {
  service: string;
  queueName: string;
  deadLetterId: string;
  eventId?: string | null;
  eventType: string;
  originalCorrelationId: string;
  replayedBy: string;
  replayedAt: string;
}

export const DEAD_LETTER_REPLAYED_EVENT_TYPE =
  EVENT_TYPES.deadLetterReplayed;
export const DEAD_LETTER_REPLAYED_VERSION = 1;
export const DEAD_LETTER_REPLAYED_PAYLOAD_KEYS = [
  'service',
  'queueName',
  'deadLetterId',
  'eventType',
  'originalCorrelationId',
  'replayedBy',
  'replayedAt',
] as const;

export type DeadLetterReplayedEvent = EventEnvelope<
  typeof DEAD_LETTER_REPLAYED_EVENT_TYPE,
  DeadLetterReplayedPayloadV1
>;
