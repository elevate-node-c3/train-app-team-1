import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import type {
  DeadLetterRecord,
  DeadLetterStorePort,
  ListDeadLettersFilter,
  RecordDeadLetterInput,
} from './dead-letter.port.js';
import {
  CLAIM_DEAD_LETTER_FOR_REPLAY_SQL,
  CLAIM_QUEUE_FOR_REPLAY_SQL,
  INSERT_DEAD_LETTER_NO_EVENT_SQL,
  INSERT_OR_UPSERT_DEAD_LETTER_SQL,
  LIST_DEAD_LETTERS_SQL,
  UPDATE_DEAD_LETTER_BY_ID_SQL,
} from './dead-letter.sql.js';

@Injectable()
export class TypeOrmDeadLetterStore implements DeadLetterStorePort {
  constructor(private readonly initializer: DataSourceInitializer) {}

  async record(input: RecordDeadLetterInput): Promise<{ id: string }> {
    const dataSource = await this.initializer.ensureInitialized();
    const service =
      input.service ||
      process.env.APP?.trim() ||
      input.queueName.split('.')[0] ||
      'unknown';
    const serializedHeaders = JSON.stringify(sanitizeHeaders(input.rawHeaders));

    if (input.dlqId) {
      const updated = (await dataSource.query(UPDATE_DEAD_LETTER_BY_ID_SQL, [
        input.dlqId,
        input.failureReason,
        input.deathReason,
        input.attempts,
        input.rawPayload,
        serializedHeaders,
      ])) as Array<{ id: string }>;
      if (updated.length > 0) {
        return { id: updated[0].id };
      }
    }

    const id = input.dlqId || randomUUID();
    if (input.eventId) {
      const rows = (await dataSource.query(INSERT_OR_UPSERT_DEAD_LETTER_SQL, [
        id,
        service,
        input.queueName,
        input.eventId,
        input.eventType,
        input.eventVersion,
        input.correlationId,
        input.failureReason,
        input.deathReason,
        input.attempts,
        input.rawPayload,
        serializedHeaders,
      ])) as Array<{ id: string }>;
      return { id: rows[0]?.id ?? id };
    }

    const rows = (await dataSource.query(INSERT_DEAD_LETTER_NO_EVENT_SQL, [
      id,
      service,
      input.queueName,
      input.eventType,
      input.eventVersion,
      input.correlationId,
      input.failureReason,
      input.deathReason,
      input.attempts,
      input.rawPayload,
      serializedHeaders,
    ])) as Array<{ id: string }>;
    return { id: rows[0]?.id ?? id };
  }

  async list(filter: ListDeadLettersFilter): Promise<DeadLetterRecord[]> {
    const dataSource = await this.initializer.ensureInitialized();
    const statusFilter =
      !filter.status || filter.status === 'all' ? null : filter.status;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = (await dataSource.query(LIST_DEAD_LETTERS_SQL, [
      filter.queueName?.trim() || null,
      statusFilter,
      limit,
    ])) as DeadLetterRow[];
    return rows.map(toRecord);
  }

  async claimForReplay(
    id: string,
    actorAccountId: string,
  ): Promise<DeadLetterRecord | null> {
    const dataSource = await this.initializer.ensureInitialized();
    const rows = unwrapRows<DeadLetterRow>(
      await dataSource.query(CLAIM_DEAD_LETTER_FOR_REPLAY_SQL, [
        id,
        actorAccountId,
      ]),
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async claimQueueForReplay(
    queueName: string,
    actorAccountId: string,
  ): Promise<DeadLetterRecord[]> {
    const dataSource = await this.initializer.ensureInitialized();
    const rows = unwrapRows<DeadLetterRow>(
      await dataSource.query(CLAIM_QUEUE_FOR_REPLAY_SQL, [
        queueName,
        actorAccountId,
      ]),
    );
    return rows.map(toRecord);
  }

  async markReplayFailed(id: string, reason: string): Promise<void> {
    const dataSource = await this.initializer.ensureInitialized();
    await dataSource.query(
      `UPDATE dead_letter_message
          SET status = 'dead_lettered',
              failure_reason = $2,
              death_reason = 'replay-failed',
              last_failed_at = now(),
              replayed_at = NULL,
              replayed_by = NULL
        WHERE id = $1`,
      [id, reason],
    );
  }
}

interface DeadLetterRow {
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
  firstFailedAt: Date | string;
  lastFailedAt: Date | string;
  rawPayload: string;
  rawHeaders: Record<string, unknown> | string;
  status: 'dead_lettered' | 'replayed';
  replayedAt: Date | string | null;
  replayedBy: string | null;
}

function toRecord(row: DeadLetterRow): DeadLetterRecord {
  const rawHeaders =
    typeof row.rawHeaders === 'string'
      ? (JSON.parse(row.rawHeaders) as Record<string, unknown>)
      : (row.rawHeaders ?? {});
  return {
    id: row.id,
    service: row.service,
    queueName: row.queueName,
    eventId: row.eventId,
    eventType: row.eventType,
    eventVersion:
      row.eventVersion === null ? null : Number(row.eventVersion),
    correlationId: row.correlationId,
    failureReason: row.failureReason,
    deathReason: row.deathReason,
    attempts: Number(row.attempts),
    firstFailedAt: new Date(row.firstFailedAt),
    lastFailedAt: new Date(row.lastFailedAt),
    rawPayload: row.rawPayload,
    rawHeaders,
    status: row.status,
    replayedAt: row.replayedAt ? new Date(row.replayedAt) : null,
    replayedBy: row.replayedBy,
  };
}

function sanitizeHeaders(
  headers: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (Buffer.isBuffer(value)) {
      out[key] = value.toString('utf8');
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function unwrapRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}
