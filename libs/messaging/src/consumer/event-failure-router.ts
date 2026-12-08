import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { ConsumeMessage } from 'amqplib';
import { redactPii } from '@app/common/logging/pii-redactor.js';
import type { EventEnvelope } from '@app/contracts';
import {
  CORRELATION_ID_HEADER,
  DEATH_REASON_HEADER,
  DLQ_ID_HEADER,
  DLQ_REPLAY_HEADER,
} from '../amqp-headers.js';
import {
  DEAD_LETTER_EXCHANGE,
  RETRY_EXCHANGE,
  retryQueueName,
} from '../amqp-topology.js';
import { messageOf } from '../error-message.js';
import {
  isPermanentEventError,
  type PermanentEventReason,
} from '../event-errors.js';
import { retryDelaysFor } from './consumer-config.js';
import {
  DEAD_LETTER_STORE,
  type DeadLetterStorePort,
} from './dead-letter.port.js';
import type { EventSubscription } from './event-subscription.js';
import { MessageRepublisher } from './message-republisher.js';
import {
  PROCESSED_EVENT_STORE,
  type ProcessedEventStorePort,
} from './processed-event.port.js';

export type Disposition = 'ack' | 'nack';

/**
 * Choose retry, dead-letter, or requeue behavior.
 * Return the action; only the consumer may acknowledge the delivery.
 */
@Injectable()
export class EventFailureRouter {
  private readonly logger = new Logger(EventFailureRouter.name);

  constructor(
    private readonly republisher: MessageRepublisher,
    @Inject(PROCESSED_EVENT_STORE)
    private readonly processedEvents: ProcessedEventStorePort,
    @Optional()
    @Inject(DEAD_LETTER_STORE)
    private readonly deadLetters?: DeadLetterStorePort,
  ) {}

  async route(
    subscription: EventSubscription,
    message: ConsumeMessage,
    envelope: EventEnvelope,
    attempt: number,
    error: unknown,
  ): Promise<Disposition> {
    const reason = messageOf(error);
    const headers = this.republisher.headersFor(message, envelope, attempt);
    const isReplay = isDlqReplay(message);

    try {
      if (isPermanentEventError(error)) {
        return await this.deadLetter(
          subscription,
          message,
          envelope,
          attempt,
          headers,
          reason,
          error.reason,
        );
      }

      if (isReplay) {
        return await this.deadLetter(
          subscription,
          message,
          envelope,
          attempt,
          headers,
          reason,
          'replay-failed',
        );
      }

      const delays = retryDelaysFor(subscription);
      if (
        attempt <= delays.length ||
        (subscription.retryIndefinitely && delays.length > 0)
      ) {
        /**
         * Say so. A handler that throws used to leave no trace anywhere: the
         * consumer hands the error straight here, and this path only
         * republished and acked. A `retryIndefinitely` subscription then loops
         * on the last delay forever, silently — one of them cycled 24 times on
         * a missing service credential, and the only evidence was the
         * `x-death` header on the parked message.
         *
         * Every attempt warns, so the loop is visible in the logs; crossing
         * the ladder errors once, because past that point nothing new will be
         * tried and the retry is no longer a retry so much as a wait.
         */
        const detail =
          `${envelope.type} ${envelope.id} on ${subscription.queueName} ` +
          `failed at attempt ${attempt}: ${redactPii(reason)}`;
        if (attempt === delays.length + 1) {
          this.logger.error(
            `Past its retry ladder and retrying indefinitely — ${detail}`,
          );
        } else {
          this.logger.warn(`Retrying — ${detail}`);
        }

        // Release the claim before republishing so a retry is not skipped as a duplicate.
        await this.processedEvents.markFailed(envelope.id, reason);
        await this.republisher.republish(
          RETRY_EXCHANGE,
          retryQueueName(
            subscription.queueName,
            delays[Math.min(attempt - 1, delays.length - 1)],
          ),
          message,
          headers,
          envelope.id,
        );
        return 'ack';
      }

      return await this.deadLetter(
        subscription,
        message,
        envelope,
        attempt,
        headers,
        reason,
        'retries-exhausted',
      );
    } catch (routingError: unknown) {
      // A failed retry publish needs requeue, not acknowledgment.
      this.logger.error(
        `Could not route failed event ${envelope.id}; requeueing: ${messageOf(
          routingError,
        )}`,
      );
      return 'nack';
    }
  }

  /** Malformed envelopes dead-letter immediately, without retry. */
  async routeUnparsed(
    subscription: EventSubscription,
    message: ConsumeMessage,
    error: unknown,
  ): Promise<Disposition> {
    const reason: PermanentEventReason = isPermanentEventError(error)
      ? error.reason
      : 'invalid-payload';
    const attempts = this.republisher.attemptFrom(message);
    const headers = this.republisher.headersFor(message, undefined, attempts);
    const existingDlqId = headerValue(message.properties.headers, DLQ_ID_HEADER);
    const correlationId =
      headerValue(headers, CORRELATION_ID_HEADER) ?? 'unknown';

    this.logger.error(
      `Dead-lettering an unreadable message on ${subscription.queueName} ` +
        `(${reason}, correlation ${correlationId}): ${redactPii(messageOf(error))}`,
    );

    try {
      const recorded = await this.deadLetters?.record({
        dlqId: existingDlqId,
        queueName: subscription.queueName,
        eventId: null,
        eventType: subscription.eventType,
        eventVersion: subscription.version,
        correlationId,
        failureReason: redactPii(messageOf(error)),
        deathReason: reason,
        attempts,
        rawPayload: message.content.toString('utf8'),
        rawHeaders: headers,
      });
      await this.republisher.republish(
        DEAD_LETTER_EXCHANGE,
        subscription.queueName,
        message,
        {
          ...headers,
          [DEATH_REASON_HEADER]: reason,
          ...(recorded?.id ? { [DLQ_ID_HEADER]: recorded.id } : {}),
        },
        undefined,
      );
      return 'ack';
    } catch (routingError: unknown) {
      this.logger.error(
        `Could not dead-letter an unreadable message; requeueing: ${messageOf(
          routingError,
        )}`,
      );
      return 'nack';
    }
  }

  private async deadLetter(
    subscription: EventSubscription,
    message: ConsumeMessage,
    envelope: EventEnvelope,
    attempt: number,
    headers: Record<string, unknown>,
    reason: string,
    deathReason: string,
  ): Promise<Disposition> {
    // The DLQ row is the record; this is so a tail of the logs shows it too.
    this.logger.error(
      `Dead-lettering ${envelope.type} ${envelope.id} from ` +
        `${subscription.queueName} after ${attempt} attempt(s) ` +
        `(${deathReason}): ${redactPii(reason)}`,
    );
    await this.processedEvents.markFailed(envelope.id, reason);
    const existingDlqId = headerValue(message.properties.headers, DLQ_ID_HEADER);
    const recorded = await this.deadLetters?.record({
      dlqId: existingDlqId,
      queueName: subscription.queueName,
      eventId: envelope.id,
      eventType: envelope.type,
      eventVersion: envelope.version,
      correlationId: envelope.correlationId,
      failureReason: redactPii(reason),
      deathReason,
      attempts: attempt,
      rawPayload: message.content.toString('utf8'),
      rawHeaders: headers,
    });
    await this.republisher.republish(
      DEAD_LETTER_EXCHANGE,
      subscription.queueName,
      message,
      {
        ...headers,
        [DEATH_REASON_HEADER]: deathReason,
        ...(recorded?.id ? { [DLQ_ID_HEADER]: recorded.id } : {}),
      },
      envelope.id,
    );
    return 'ack';
  }
}

function isDlqReplay(message: ConsumeMessage): boolean {
  return headerValue(message.properties.headers, DLQ_REPLAY_HEADER) === 'true';
}

function headerValue(
  headers: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const raw = headers?.[key];
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return undefined;
}
