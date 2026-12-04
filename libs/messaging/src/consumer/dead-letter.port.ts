export const DEAD_LETTER_STORE = Symbol('DEAD_LETTER_STORE');
export const DEAD_LETTER_SERVICE_NAME_TOKEN = Symbol(
  'DEAD_LETTER_SERVICE_NAME_TOKEN',
);

export type DeadLetterStatus = 'dead_lettered' | 'replayed';

export interface DeadLetterRecord {
  id: string;
  service: string;
  queueName: string;
  eventId: string | null;
  eventType: string;
  eventVersion: number | null;
  correlationId: string;
  failureReason: string;
  deathReason: string;
  attempts: number;
  firstFailedAt: Date;
  lastFailedAt: Date;
  rawPayload: string;
  rawHeaders: Record<string, unknown>;
  status: DeadLetterStatus;
  replayedAt: Date | null;
  replayedBy: string | null;
}

export interface RecordDeadLetterInput {
  dlqId?: string;
  service?: string;
  queueName: string;
  eventId: string | null;
  eventType: string;
  eventVersion: number | null;
  correlationId: string;
  failureReason: string;
  deathReason: string;
  attempts: number;
  rawPayload: string;
  rawHeaders: Record<string, unknown>;
}

export interface ListDeadLettersFilter {
  queueName?: string;
  status?: string;
  limit?: number;
}

export interface DeadLetterStorePort {
  record(input: RecordDeadLetterInput): Promise<{ id: string }>;
  list(filter: ListDeadLettersFilter): Promise<DeadLetterRecord[]>;
  claimForReplay(
    id: string,
    actorAccountId: string,
  ): Promise<DeadLetterRecord | null>;
  claimQueueForReplay(
    queueName: string,
    actorAccountId: string,
  ): Promise<DeadLetterRecord[]>;
  markReplayFailed(id: string, reason: string): Promise<void>;
}
