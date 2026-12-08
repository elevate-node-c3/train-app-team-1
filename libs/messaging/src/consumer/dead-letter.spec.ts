import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { ConsumeMessage } from 'amqplib';
import {
  DEAD_LETTER_REPLAYED_EVENT_TYPE,
  type EventEnvelope,
} from '@app/contracts';
import { redactPii } from '@app/common/logging/pii-redactor.js';
import {
  DLQ_ID_HEADER,
  DLQ_REPLAY_HEADER,
  ATTEMPT_HEADER,
  CORRELATION_ID_HEADER,
  DEATH_REASON_HEADER,
} from '../amqp-headers.js';
import { DEAD_LETTER_EXCHANGE, REQUEUE_EXCHANGE } from '../amqp-topology.js';
import { EventFailureRouter } from './event-failure-router.js';
import { MessageRepublisher } from './message-republisher.js';
import type { EventSubscription } from './event-subscription.js';
import type { ProcessedEventStorePort } from './processed-event.port.js';
import type {
  DeadLetterRecord,
  DeadLetterStorePort,
} from './dead-letter.port.js';
import { DeadLetterAdminService } from './dead-letter-admin.service.js';

function makeEnvelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    id: randomUUID(),
    type: 'booking.confirmed',
    version: 1,
    occurredAt: '2026-12-04T19:00:00.000Z',
    correlationId: 'corr-dlq-1',
    producer: 'booking',
    payload: {
      bookingReference: 'book-1',
      email: 'traveller@example.com',
      phone: '+201001234567',
      nationalId: '29901011234567',
      passengerName: 'Sara Hassan',
      secretToken: 'pi_123_secret_abc',
    },
    ...overrides,
  };
}

function makeMessage(
  body: unknown,
  headers: Record<string, unknown> = {},
): ConsumeMessage {
  return {
    content: Buffer.from(
      typeof body === 'string' ? body : JSON.stringify(body),
    ),
    fields: {
      redelivered: false,
      deliveryTag: 1,
      exchange: 'train.events',
      routingKey: 'booking.confirmed',
    },
    properties: {
      headers: {
        [CORRELATION_ID_HEADER]: 'corr-dlq-1',
        ...headers,
      },
      persistent: true,
      contentType: 'application/json',
      contentEncoding: 'utf-8',
      type: 'booking.confirmed',
    },
  } as unknown as ConsumeMessage;
}

describe('PII redactor for DLQ payloads', () => {
  it('masks email keys and strings, phone, nationalId, passengerName, and secrets', () => {
    const masked = redactPii({
      email: 'alice.smith@example.com',
      phone: '+201001234567',
      nationalId: '29901011234567',
      passengerName: 'Alice Smith',
      fullName: 'Alice Smith',
      note: 'failed sending to bob@test.org for 29901011234567',
    });

    expect(masked.email).toBe('a***@example.com');
    expect(masked.phone).toBe('[REDACTED]');
    expect(masked.nationalId).toBe('[REDACTED]');
    expect(masked.passengerName).toBe('[REDACTED]');
    expect(masked.fullName).toBe('[REDACTED]');
    expect(masked.note).toBe(
      'failed sending to b***@test.org for [REDACTED]',
    );
  });
});

describe('EventFailureRouter with DeadLetterStorePort & no-loop replay', () => {
  it('records exhausted retries in DeadLetterStorePort with masked failure reason', async () => {
    const republish = vi.fn().mockResolvedValue(undefined);
    const republisher = {
      headersFor: MessageRepublisher.prototype.headersFor,
      attemptFrom: MessageRepublisher.prototype.attemptFrom,
      republish,
    } as unknown as MessageRepublisher;

    const processedEvents: ProcessedEventStorePort = {
      claim: vi.fn(),
      markHandled: vi.fn(),
      markSkipped: vi.fn(),
      markFailed: vi.fn().mockResolvedValue(undefined),
    };
    const deadLetters: DeadLetterStorePort = {
      record: vi.fn().mockResolvedValue({ id: 'dlq-1' }),
      list: vi.fn(),
      claimForReplay: vi.fn(),
      claimQueueForReplay: vi.fn(),
      markReplayFailed: vi.fn(),
    };

    const router = new EventFailureRouter(
      republisher,
      processedEvents,
      deadLetters,
    );
    const envelope = makeEnvelope();
    const sub: EventSubscription = {
      eventType: 'booking.confirmed',
      version: 1,
      queueName: 'notification.booking.confirmed',
      handler: { handle: vi.fn() },
      retryDelaysMs: [1000, 3000],
    };

    const disposition = await router.route(
      sub,
      makeMessage(envelope),
      envelope,
      3,
      new Error('SMTP rejected user@example.com'),
    );

    expect(disposition).toBe('ack');
    expect(republish).toHaveBeenCalledWith(
      DEAD_LETTER_EXCHANGE,
      'notification.booking.confirmed',
      expect.anything(),
      expect.objectContaining({
        [DEATH_REASON_HEADER]: 'retries-exhausted',
      }),
      envelope.id,
    );
    expect(deadLetters.record).toHaveBeenCalledWith(
      expect.objectContaining({
        queueName: 'notification.booking.confirmed',
        eventId: envelope.id,
        eventType: 'booking.confirmed',
        correlationId: 'corr-dlq-1',
        failureReason: 'SMTP rejected u***@example.com',
        deathReason: 'retries-exhausted',
        attempts: 3,
      }),
    );
  });

  it('routes a failed DLQ replay straight back to DLX without looping even when retryIndefinitely is true', async () => {
    const republish = vi.fn().mockResolvedValue(undefined);
    const republisher = {
      headersFor: MessageRepublisher.prototype.headersFor,
      attemptFrom: MessageRepublisher.prototype.attemptFrom,
      republish,
    } as unknown as MessageRepublisher;
    const processedEvents: ProcessedEventStorePort = {
      claim: vi.fn(),
      markHandled: vi.fn(),
      markSkipped: vi.fn(),
      markFailed: vi.fn().mockResolvedValue(undefined),
    };
    const deadLetters: DeadLetterStorePort = {
      record: vi.fn().mockResolvedValue({ id: 'dlq-99' }),
      list: vi.fn(),
      claimForReplay: vi.fn(),
      claimQueueForReplay: vi.fn(),
      markReplayFailed: vi.fn(),
    };

    const router = new EventFailureRouter(
      republisher,
      processedEvents,
      deadLetters,
    );
    const envelope = makeEnvelope();
    const sub: EventSubscription = {
      eventType: 'booking.confirmed',
      version: 1,
      queueName: 'notification.booking.confirmed',
      handler: { handle: vi.fn() },
      retryDelaysMs: [1000, 3000],
      retryIndefinitely: true,
    };

    const msg = makeMessage(envelope, {
      [DLQ_REPLAY_HEADER]: 'true',
      [DLQ_ID_HEADER]: 'dlq-99',
      [ATTEMPT_HEADER]: '4',
    });

    const disposition = await router.route(
      sub,
      msg,
      envelope,
      4,
      new Error('still broken'),
    );

    expect(disposition).toBe('ack');
    expect(republish).toHaveBeenCalledTimes(1);
    expect(republish).toHaveBeenCalledWith(
      DEAD_LETTER_EXCHANGE,
      'notification.booking.confirmed',
      expect.anything(),
      expect.objectContaining({
        [DEATH_REASON_HEADER]: 'replay-failed',
      }),
      envelope.id,
    );
    expect(deadLetters.record).toHaveBeenCalledWith(
      expect.objectContaining({
        dlqId: 'dlq-99',
        deathReason: 'replay-failed',
      }),
    );
  });

  it('preserves existing dlqId header on routeUnparsed when an unparsed replay fails again', async () => {
    const republish = vi.fn().mockResolvedValue(undefined);
    const republisher = {
      headersFor: MessageRepublisher.prototype.headersFor,
      attemptFrom: MessageRepublisher.prototype.attemptFrom,
      republish,
    } as unknown as MessageRepublisher;
    const processedEvents: ProcessedEventStorePort = {
      claim: vi.fn(),
      markHandled: vi.fn(),
      markSkipped: vi.fn(),
      markFailed: vi.fn(),
    };
    const deadLetters: DeadLetterStorePort = {
      record: vi.fn().mockResolvedValue({ id: 'unparsed-1' }),
      list: vi.fn(),
      claimForReplay: vi.fn(),
      claimQueueForReplay: vi.fn(),
      markReplayFailed: vi.fn(),
    };

    const router = new EventFailureRouter(
      republisher,
      processedEvents,
      deadLetters,
    );
    const sub: EventSubscription = {
      eventType: 'booking.confirmed',
      version: 1,
      queueName: 'notification.booking.confirmed',
      handler: { handle: vi.fn() },
    };

    await router.routeUnparsed(
      sub,
      makeMessage('not-json', { [DLQ_ID_HEADER]: 'unparsed-1' }),
      new Error('Unexpected token'),
    );

    expect(deadLetters.record).toHaveBeenCalledWith(
      expect.objectContaining({
        dlqId: 'unparsed-1',
        eventId: null,
        deathReason: 'invalid-payload',
      }),
    );
  });
});

describe('DeadLetterAdminService', () => {
  it('masks PII on list() and publishes raw payload + audit event on replayOne()', async () => {
    const envelope = makeEnvelope();
    const record: DeadLetterRecord = {
      id: '11111111-1111-4111-8111-111111111111',
      service: 'notification',
      queueName: 'notification.booking.confirmed',
      eventId: envelope.id,
      eventType: envelope.type,
      eventVersion: 1,
      correlationId: envelope.correlationId,
      failureReason: 'failed for t***@example.com',
      deathReason: 'retries-exhausted',
      attempts: 4,
      firstFailedAt: new Date('2026-12-04T18:00:00.000Z'),
      lastFailedAt: new Date('2026-12-04T18:05:00.000Z'),
      rawPayload: JSON.stringify(envelope),
      rawHeaders: { 'x-correlation-id': envelope.correlationId },
      status: 'dead_lettered',
      replayedAt: null,
      replayedBy: null,
    };

    const store: DeadLetterStorePort = {
      record: vi.fn(),
      list: vi.fn().mockResolvedValue([record]),
      claimForReplay: vi.fn().mockResolvedValue({
        ...record,
        status: 'replayed',
        replayedAt: new Date('2026-12-04T18:10:00.000Z'),
        replayedBy: 'operator-1',
      }),
      claimQueueForReplay: vi.fn().mockResolvedValue([]),
      markReplayFailed: vi.fn(),
    };

    const published: Array<{ exchange: string; routingKey: string; body: string; opts: any }> = [];
    const confirmChannel = {
      publish: vi.fn((exchange, routingKey, body, opts, cb) => {
        published.push({
          exchange,
          routingKey,
          body: body.toString('utf8'),
          opts,
        });
        cb(null);
      }),
      get: vi.fn().mockResolvedValue(false),
    };
    const amqp = {
      ensureConfirmChannel: vi.fn().mockResolvedValue(confirmChannel),
      ensureChannel: vi.fn().mockResolvedValue(confirmChannel),
    };
    const outboxEvents: unknown[] = [];
    const outbox = {
      append: vi.fn(async (_ctx, event) => {
        outboxEvents.push(event);
      }),
    };
    const unitOfWork = {
      withTransaction: vi.fn(async (work) => work({})),
    };

    const admin = new DeadLetterAdminService(
      'notification',
      store,
      amqp as any,
      unitOfWork as any,
      outbox as any,
    );

    const listed = await admin.list({ limit: 20 });
    expect(listed.items).toHaveLength(1);
    const parsedMasked = JSON.parse(listed.items[0].maskedPayloadJson);
    expect(parsedMasked.payload.email).toBe('t***@example.com');
    expect(parsedMasked.payload.phone).toBe('[REDACTED]');
    expect(parsedMasked.payload.nationalId).toBe('[REDACTED]');
    expect(parsedMasked.payload.passengerName).toBe('[REDACTED]');

    const replayed = await admin.replayOne(
      record.id,
      'operator-1',
      'ops-corr-1',
    );
    expect(replayed.status).toBe('replayed');
    expect(published).toHaveLength(1);
    expect(published[0].exchange).toBe(REQUEUE_EXCHANGE);
    expect(published[0].routingKey).toBe('notification.booking.confirmed');
    expect(published[0].opts.headers[DLQ_REPLAY_HEADER]).toBe('true');
    expect(published[0].opts.headers[DLQ_ID_HEADER]).toBe(record.id);
    // Original unmasked payload goes back onto the queue so the consumer can still read it!
    expect(JSON.parse(published[0].body).payload.email).toBe(
      'traveller@example.com',
    );
    expect(outboxEvents).toHaveLength(1);
    expect((outboxEvents[0] as EventEnvelope).type).toBe(
      DEAD_LETTER_REPLAYED_EVENT_TYPE,
    );
  });
});

/**
 * A handler that throws used to leave no trace: the consumer hands the error
 * to the router, and the retry path only republished and acked. One
 * `retryIndefinitely` subscription cycled 24 times on a missing service
 * credential with nothing in any service's logs — the only evidence was the
 * `x-death` header on the parked message. These keep it audible.
 */
describe('EventFailureRouter says when a handler fails', () => {
  function routerFor(): {
    router: EventFailureRouter;
    republish: ReturnType<typeof vi.fn>;
  } {
    const republish = vi.fn().mockResolvedValue(undefined);
    const republisher = {
      headersFor: MessageRepublisher.prototype.headersFor,
      attemptFrom: MessageRepublisher.prototype.attemptFrom,
      republish,
    } as unknown as MessageRepublisher;
    const processedEvents: ProcessedEventStorePort = {
      claim: vi.fn(),
      markHandled: vi.fn(),
      markSkipped: vi.fn(),
      markFailed: vi.fn().mockResolvedValue(undefined),
    };

    return {
      router: new EventFailureRouter(republisher, processedEvents),
      republish,
    };
  }

  const subscription = (
    overrides: Partial<EventSubscription> = {},
  ): EventSubscription => ({
    eventType: 'booking.confirmed',
    version: 1,
    queueName: 'notification.booking.confirmed',
    handler: { handle: vi.fn() },
    retryDelaysMs: [1000, 3000],
    ...overrides,
  });

  it('warns on every retry, naming the event, the queue and the attempt', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const { router } = routerFor();
    const envelope = makeEnvelope();

    await router.route(
      subscription(),
      makeMessage(envelope),
      envelope,
      1,
      new Error('identity refused the lookup'),
    );

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('booking.confirmed');
    expect(line).toContain(envelope.id);
    expect(line).toContain('notification.booking.confirmed');
    expect(line).toContain('attempt 1');
    expect(line).toContain('identity refused the lookup');
    warn.mockRestore();
  });

  /** The case that hid for 24 attempts: retrying forever is not a retry. */
  it('errors once when an indefinite retry passes its ladder', async () => {
    const error = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const { router } = routerFor();
    const envelope = makeEnvelope();
    const sub = subscription({ retryIndefinitely: true });

    // Two delays, so attempt 3 is the first past the ladder.
    for (const attempt of [1, 2, 3, 4]) {
      await router.route(
        sub,
        makeMessage(envelope),
        envelope,
        attempt,
        new Error('still refused'),
      );
    }

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('retrying indefinitely');
    // The loop stays visible after the one error, rather than going quiet.
    expect(warn).toHaveBeenCalledTimes(3);
    error.mockRestore();
    warn.mockRestore();
  });

  it('errors when it dead-letters, with the reason masked', async () => {
    const error = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const { router } = routerFor();
    const envelope = makeEnvelope();

    await router.route(
      subscription(),
      makeMessage(envelope),
      envelope,
      3,
      new Error('could not send to traveller@example.com'),
    );

    expect(error).toHaveBeenCalledTimes(1);
    const line = String(error.mock.calls[0][0]);
    expect(line).toContain('Dead-lettering');
    expect(line).toContain('retries-exhausted');
    expect(line).toContain('3 attempt(s)');
    // The log is a log, not an exemption from §2.4.
    expect(line).toContain('t***@example.com');
    expect(line).not.toContain('traveller@example.com');
    error.mockRestore();
  });
});
