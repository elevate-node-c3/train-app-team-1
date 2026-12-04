import type { Metadata } from '@grpc/grpc-js';
import type { Observable } from 'rxjs';
import { getProtoPath } from '../proto-path.js';

export const DEAD_LETTER_PACKAGE_NAME = 'train.deadletter.v1';
export const DEAD_LETTER_SERVICE_NAME = 'DeadLetterService';

export function getDeadLetterProtoPath(): string {
  return getProtoPath('dead_letter.proto');
}

export interface ListDeadLettersRequest {
  queueName?: string;
  status?: string;
  limit?: number;
}

export interface DeadLetterEntry {
  id: string;
  service: string;
  queueName: string;
  eventId: string;
  eventType: string;
  correlationId: string;
  failureReason: string;
  deathReason: string;
  attempts: number;
  firstFailedAt: string;
  lastFailedAt: string;
  status: string;
  replayedAt: string;
  replayedBy: string;
  maskedPayloadJson: string;
}

export interface ListDeadLettersResponse {
  items: DeadLetterEntry[];
}

export interface ReplayDeadLetterRequest {
  id: string;
  actorAccountId: string;
}

export interface ReplayDeadLetterResponse {
  id: string;
  service: string;
  queueName: string;
  status: string;
}

export interface ReplayDeadLetterQueueRequest {
  queueName: string;
  actorAccountId: string;
}

export interface ReplayDeadLetterQueueResponse {
  service: string;
  queueName: string;
  replayedCount: number;
  deadLetterIds: string[];
}

export interface DeadLetterGrpcService {
  listDeadLetters(
    request: ListDeadLettersRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ListDeadLettersResponse>;
  replayDeadLetter(
    request: ReplayDeadLetterRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ReplayDeadLetterResponse>;
  replayDeadLetterQueue(
    request: ReplayDeadLetterQueueRequest,
    metadata?: Metadata,
    options?: Record<string, unknown>,
  ): Observable<ReplayDeadLetterQueueResponse>;
}
