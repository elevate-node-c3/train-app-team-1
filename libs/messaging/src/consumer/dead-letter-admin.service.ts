import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { redactPii } from '@app/common/logging/pii-redactor.js';
import {
  UNIT_OF_WORK,
  type UnitOfWorkPort,
} from '@app/common/persistence/unit-of-work.port.js';
import {
  DEAD_LETTER_REPLAYED_EVENT_TYPE,
  DEAD_LETTER_REPLAYED_VERSION,
  ErrorCode,
  type DeadLetterEntry,
  type DeadLetterReplayedPayloadV1,
  type EventEnvelope,
  type ListDeadLettersRequest,
  type ListDeadLettersResponse,
  type ReplayDeadLetterQueueResponse,
  type ReplayDeadLetterResponse,
} from '@app/contracts';
import { AmqpClientService } from '../amqp-client.service.js';
import {
  CORRELATION_ID_HEADER,
  DLQ_ID_HEADER,
  DLQ_REPLAY_HEADER,
} from '../amqp-headers.js';
import {
  deadLetterQueueName,
  REQUEUE_EXCHANGE,
} from '../amqp-topology.js';
import { messageOf } from '../error-message.js';
import { OUTBOX, type OutboxPort } from '../outbox/outbox.port.js';
import {
  DEAD_LETTER_SERVICE_NAME_TOKEN,
  DEAD_LETTER_STORE,
  type DeadLetterRecord,
  type DeadLetterStorePort,
} from './dead-letter.port.js';

export class DeadLetterRefusalError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
    this.name = 'DeadLetterRefusalError';
  }
}

@Injectable()
export class DeadLetterAdminService {
  private readonly logger = new Logger(DeadLetterAdminService.name);

  constructor(
    @Inject(DEAD_LETTER_SERVICE_NAME_TOKEN)
    private readonly serviceName: string,
    @Inject(DEAD_LETTER_STORE)
    private readonly store: DeadLetterStorePort,
    private readonly amqp: AmqpClientService,
    @Optional()
    @Inject(UNIT_OF_WORK)
    private readonly unitOfWork?: UnitOfWorkPort,
    @Optional()
    @Inject(OUTBOX)
    private readonly outbox?: OutboxPort,
  ) {}

  async list(request: ListDeadLettersRequest): Promise<ListDeadLettersResponse> {
    const records = await this.store.list({
      queueName: request.queueName,
      status: request.status || 'dead_lettered',
      limit: request.limit,
    });
    return {
      items: records.map((row) => this.toEntry(row)),
    };
  }

  async replayOne(
    id: string,
    actorAccountId: string,
    correlationId: string = randomUUID(),
  ): Promise<ReplayDeadLetterResponse> {
    const claimed = await this.store.claimForReplay(id, actorAccountId);
    if (!claimed) {
      throw new DeadLetterRefusalError(ErrorCode.RESOURCE_NOT_FOUND);
    }

    try {
      await this.publishToMainQueue(claimed);
      await this.drainMatchingFromDlq(claimed);
      await this.appendReplayAudit(claimed, actorAccountId, correlationId);
    } catch (error: unknown) {
      await this.store.markReplayFailed(
        claimed.id,
        redactPii(messageOf(error)),
      );
      throw error;
    }

    return {
      id: claimed.id,
      service: claimed.service || this.serviceName,
      queueName: claimed.queueName,
      status: 'replayed',
    };
  }

  async replayQueue(
    queueName: string,
    actorAccountId: string,
    correlationId: string = randomUUID(),
  ): Promise<ReplayDeadLetterQueueResponse> {
    const rows = await this.store.claimQueueForReplay(queueName, actorAccountId);
    const replayedIds: string[] = [];

    for (const row of rows) {
      try {
        await this.publishToMainQueue(row);
        await this.appendReplayAudit(row, actorAccountId, correlationId);
        replayedIds.push(row.id);
      } catch (error: unknown) {
        await this.store.markReplayFailed(
          row.id,
          redactPii(messageOf(error)),
        );
        throw error;
      }
    }

    if (rows.length > 0) {
      await this.purgeDlqBestEffort(queueName);
    }

    return {
      service: this.serviceName,
      queueName,
      replayedCount: replayedIds.length,
      deadLetterIds: replayedIds,
    };
  }

  private async publishToMainQueue(record: DeadLetterRecord): Promise<void> {
    const channel = await this.amqp.ensureConfirmChannel();
    const headers: Record<string, unknown> = {
      ...record.rawHeaders,
      [DLQ_REPLAY_HEADER]: 'true',
      [DLQ_ID_HEADER]: record.id,
      [CORRELATION_ID_HEADER]: record.correlationId,
    };

    await new Promise<void>((resolve, reject) => {
      try {
        channel.publish(
          REQUEUE_EXCHANGE,
          record.queueName,
          Buffer.from(record.rawPayload, 'utf8'),
          {
            persistent: true,
            contentType: 'application/json',
            contentEncoding: 'utf-8',
            ...(record.eventId ? { messageId: record.eventId } : {}),
            type: record.eventType,
            timestamp: Math.floor(Date.now() / 1000),
            headers,
          },
          (error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          },
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  private async appendReplayAudit(
    record: DeadLetterRecord,
    actorAccountId: string,
    correlationId: string,
  ): Promise<void> {
    if (!this.outbox || !this.unitOfWork) return;
    const now = new Date();
    const event: EventEnvelope<
      typeof DEAD_LETTER_REPLAYED_EVENT_TYPE,
      DeadLetterReplayedPayloadV1
    > = {
      id: randomUUID(),
      type: DEAD_LETTER_REPLAYED_EVENT_TYPE,
      version: DEAD_LETTER_REPLAYED_VERSION,
      occurredAt: now.toISOString(),
      correlationId,
      producer: this.serviceName,
      payload: {
        service: record.service || this.serviceName,
        queueName: record.queueName,
        deadLetterId: record.id,
        eventId: record.eventId,
        eventType: record.eventType,
        originalCorrelationId: record.correlationId,
        replayedBy: actorAccountId,
        replayedAt: now.toISOString(),
      },
    };
    await this.unitOfWork.withTransaction((ctx) =>
      this.outbox!.append(ctx, event),
    );
  }

  private async drainMatchingFromDlq(record: DeadLetterRecord): Promise<void> {
    try {
      const channel = await this.amqp.ensureChannel();
      const dlq = deadLetterQueueName(record.queueName);
      const scanned: Array<{ tag: unknown; msg: any; match: boolean }> = [];
      for (let i = 0; i < 100; i += 1) {
        const msg = await channel.get(dlq, { noAck: false });
        if (!msg) break;
        const headerDlqId = headerText(msg.properties.headers?.[DLQ_ID_HEADER]);
        const match =
          headerDlqId === record.id ||
          (Boolean(record.eventId) &&
            msg.properties.messageId === record.eventId);
        scanned.push({ tag: msg, msg, match });
        if (match) break;
      }
      for (const entry of scanned) {
        if (entry.match) {
          channel.ack(entry.msg);
        } else {
          channel.nack(entry.msg, false, true);
        }
      }
    } catch (error: unknown) {
      this.logger.debug(
        `DLQ AMQP drain skipped for ${record.queueName}: ${messageOf(error)}`,
      );
    }
  }

  private async purgeDlqBestEffort(queueName: string): Promise<void> {
    try {
      const channel = await this.amqp.ensureChannel();
      await channel.purgeQueue(deadLetterQueueName(queueName));
    } catch (error: unknown) {
      this.logger.debug(
        `DLQ purge skipped for ${queueName}: ${messageOf(error)}`,
      );
    }
  }

  private toEntry(record: DeadLetterRecord): DeadLetterEntry {
    return {
      id: record.id,
      service: record.service || this.serviceName,
      queueName: record.queueName,
      eventId: record.eventId ?? '',
      eventType: record.eventType,
      correlationId: record.correlationId,
      failureReason: redactPii(record.failureReason),
      deathReason: record.deathReason,
      attempts: record.attempts,
      firstFailedAt: record.firstFailedAt.toISOString(),
      lastFailedAt: record.lastFailedAt.toISOString(),
      status: record.status,
      replayedAt: record.replayedAt ? record.replayedAt.toISOString() : '',
      replayedBy: record.replayedBy ?? '',
      maskedPayloadJson: maskRawPayload(record.rawPayload),
    };
  }
}

function maskRawPayload(rawPayload: string): string {
  try {
    const parsed: unknown = JSON.parse(rawPayload);
    return JSON.stringify(redactPii(parsed));
  } catch {
    return JSON.stringify({ raw: redactPii(rawPayload) });
  }
}

function headerText(value: unknown): string | undefined {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'string') return value;
  return undefined;
}
