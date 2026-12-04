import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_SAGA_SWEPT_EVENT_TYPE,
  BOOKING_SAGA_SWEPT_PAYLOAD_KEYS,
  BOOKING_SAGA_SWEPT_VERSION,
  DEAD_LETTER_PACKAGE_NAME,
  DEAD_LETTER_REPLAYED_EVENT_TYPE,
  DEAD_LETTER_REPLAYED_PAYLOAD_KEYS,
  DEAD_LETTER_REPLAYED_VERSION,
  DEAD_LETTER_SERVICE_NAME,
  EVENT_TYPES,
  RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE,
  RECONCILIATION_DISCREPANCY_FOUND_PAYLOAD_KEYS,
  RECONCILIATION_DISCREPANCY_FOUND_VERSION,
  RECONCILIATION_DISCREPANCY_REPAIRED_EVENT_TYPE,
  RECONCILIATION_DISCREPANCY_REPAIRED_PAYLOAD_KEYS,
  RECONCILIATION_DISCREPANCY_REPAIRED_VERSION,
  getDeadLetterProtoPath,
  isEventEnvelope,
} from '@app/contracts';

describe('PLAT-4 contracts: reconciliation, sweeper, and dead-letter events + protos', () => {
  it('registers the 4 domain event keys in EVENT_TYPES', () => {
    expect(EVENT_TYPES.reconciliationDiscrepancyFound).toBe(
      'payment.reconciliation.discrepancy-found',
    );
    expect(EVENT_TYPES.reconciliationDiscrepancyRepaired).toBe(
      'payment.reconciliation.discrepancy-repaired',
    );
    expect(EVENT_TYPES.bookingSagaSwept).toBe('booking.saga.swept');
    expect(EVENT_TYPES.deadLetterReplayed).toBe(
      'platform.dead-letter.replayed',
    );
  });

  it('exposes dead_letter.proto path and gRPC package/service constants', () => {
    expect(DEAD_LETTER_PACKAGE_NAME).toBe('train.deadletter.v1');
    expect(DEAD_LETTER_SERVICE_NAME).toBe('DeadLetterService');
    expect(existsSync(getDeadLetterProtoPath())).toBe(true);
  });

  it('defines versioned event constants and non-empty payload key lists', () => {
    expect(RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE).toBe(
      'payment.reconciliation.discrepancy-found',
    );
    expect(RECONCILIATION_DISCREPANCY_FOUND_VERSION).toBe(1);
    expect(RECONCILIATION_DISCREPANCY_FOUND_PAYLOAD_KEYS).toEqual(
      expect.arrayContaining([
        'runId',
        'discrepancyKey',
        'category',
        'severity',
        'reason',
        'beforeStateJson',
        'occurredAt',
      ]),
    );

    expect(RECONCILIATION_DISCREPANCY_REPAIRED_EVENT_TYPE).toBe(
      'payment.reconciliation.discrepancy-repaired',
    );
    expect(RECONCILIATION_DISCREPANCY_REPAIRED_VERSION).toBe(1);
    expect(RECONCILIATION_DISCREPANCY_REPAIRED_PAYLOAD_KEYS).toEqual(
      expect.arrayContaining([
        'runId',
        'discrepancyKey',
        'category',
        'reason',
        'beforeStateJson',
        'afterStateJson',
        'actorType',
        'occurredAt',
      ]),
    );

    expect(BOOKING_SAGA_SWEPT_EVENT_TYPE).toBe('booking.saga.swept');
    expect(BOOKING_SAGA_SWEPT_VERSION).toBe(1);
    expect(BOOKING_SAGA_SWEPT_PAYLOAD_KEYS).toEqual(
      expect.arrayContaining([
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
      ]),
    );

    expect(DEAD_LETTER_REPLAYED_EVENT_TYPE).toBe(
      'platform.dead-letter.replayed',
    );
    expect(DEAD_LETTER_REPLAYED_VERSION).toBe(1);
    expect(DEAD_LETTER_REPLAYED_PAYLOAD_KEYS).toEqual(
      expect.arrayContaining([
        'service',
        'queueName',
        'deadLetterId',
        'eventType',
        'originalCorrelationId',
        'replayedBy',
        'replayedAt',
      ]),
    );
  });

  it('validates reconciliation/sweeper/dlq envelopes with isEventEnvelope', () => {
    const sample = {
      id: '11111111-1111-4111-8111-111111111111',
      type: RECONCILIATION_DISCREPANCY_FOUND_EVENT_TYPE,
      version: 1,
      occurredAt: '2026-12-04T19:00:00.000Z',
      correlationId: '22222222-2222-4222-8222-222222222222',
      producer: 'payment',
      payload: {
        runId: '33333333-3333-4333-8333-333333333333',
        discrepancyKey: 'tickets_without_charge:booking-1',
        category: 'TICKETS_WITHOUT_CHARGE',
        severity: 'critical',
        reason: 'Active tickets exist without a succeeded Stripe charge',
        beforeStateJson: '{}',
        occurredAt: '2026-12-04T19:00:00.000Z',
      },
    };
    expect(isEventEnvelope(sample)).toBe(true);
  });
});
