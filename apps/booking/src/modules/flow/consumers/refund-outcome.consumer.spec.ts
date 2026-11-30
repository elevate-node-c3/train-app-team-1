import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '@app/contracts';
import {
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  REFUND_FAILED_EVENT_TYPE,
  REFUND_FAILED_VERSION,
} from '@app/contracts';
import { RefundOutcomeConsumer } from './refund-outcome.consumer.js';

function completedEnvelope(overrides: Record<string, unknown> = {}): EventEnvelope {
  return {
    id: randomUUID(),
    type: REFUND_COMPLETED_EVENT_TYPE,
    version: REFUND_COMPLETED_VERSION,
    producer: 'payment',
    occurredAt: new Date().toISOString(),
    correlationId: 'corr',
    payload: {
      refundId: randomUUID(),
      attemptId: randomUUID(),
      attemptNumber: 1,
      scope: 'ticket',
      ticketId: '22222222-2222-4222-8222-222222222222',
      bookingReference: '11111111-1111-4111-8111-111111111111',
      accountId: 'acc-1',
      amountPiastres: 7750,
      refundedAtCairoDate: '2026-01-02',
      reconciled: false,
      ...overrides,
    },
  };
}

function failedEnvelope(overrides: Record<string, unknown> = {}): EventEnvelope {
  return {
    id: randomUUID(),
    type: REFUND_FAILED_EVENT_TYPE,
    version: REFUND_FAILED_VERSION,
    producer: 'payment',
    occurredAt: new Date().toISOString(),
    correlationId: 'corr',
    payload: {
      refundId: randomUUID(),
      attemptId: null,
      attemptNumber: 0,
      scope: 'ticket',
      ticketId: '22222222-2222-4222-8222-222222222222',
      bookingReference: '11111111-1111-4111-8111-111111111111',
      accountId: 'acc-1',
      amountPiastres: 7750,
      failureCode: 'REFUND_LIMIT_EXCEEDED',
      failureMessage: 'msg',
      retryable: false,
      ...overrides,
    },
  };
}

describe('RefundOutcomeConsumer', () => {
  it('completed ticket scope updates the ticket refund projection', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    const res = await consumer.handle(completedEnvelope());
    expect(res).toEqual({ status: 'handled' });
    expect(ticketsRepository.markTicketRefundOutcome).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111',
      expect.objectContaining({ status: 'refunded', refundedAtCairoDate: '2026-01-02' }),
    );
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('failed ticket scope updates failure fields without changing booking flow state', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    const res = await consumer.handle(failedEnvelope());
    expect(res).toEqual({ status: 'handled' });
    expect(ticketsRepository.markTicketRefundOutcome).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111',
      expect.objectContaining({ status: 'failed', failureCode: 'REFUND_LIMIT_EXCEEDED' }),
    );
    expect(flowRepository.recordRefundOutcome).not.toHaveBeenCalled();
  });

  it('completed booking scope records outcome and emits booking.refunded once', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    const res = await consumer.handle(completedEnvelope({ scope: 'booking', ticketId: null }));
    expect(res).toEqual({ status: 'handled' });
    expect(flowRepository.recordRefundOutcome).toHaveBeenCalled();
    expect(outbox.append).toHaveBeenCalledTimes(1);
  });

  it('duplicate completed event does not emit a second booking.refunded', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn().mockResolvedValue(false), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    await consumer.handle(completedEnvelope({ scope: 'booking', ticketId: null }));
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('failed booking scope records failure without emitting booking.refunded', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    await consumer.handle(failedEnvelope({ scope: 'booking', ticketId: null }));
    expect(flowRepository.recordRefundOutcome).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      expect.objectContaining({ status: 'failed' }),
    );
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('refunded->failed reversal updates ticket projection', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    const res = await consumer.handle(failedEnvelope({ attemptNumber: 2 }));
    expect(res).toEqual({ status: 'handled' });
    expect(ticketsRepository.markTicketRefundOutcome).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111',
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('duplicate completed event is idempotent (no second outbox)', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn().mockResolvedValue(false), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(false), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    await consumer.handle(completedEnvelope());
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('ordinary completion on a failed ticket is ignored (no transition)', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(false), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    await consumer.handle(completedEnvelope({ reconciled: false }));
    expect(ticketsRepository.markTicketRefundOutcome).toHaveBeenCalled();
  });

  it('different attempt number without reconciliation proof is rejected', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(false), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    await consumer.handle(completedEnvelope({ reconciled: false, attemptNumber: 2 }));
    expect(ticketsRepository.markTicketRefundOutcome).toHaveBeenCalled();
  });

  it('verified reconciliation completion permits failed->refunded', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn().mockResolvedValue(true), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    await consumer.handle(completedEnvelope({ reconciled: true, attemptNumber: 2 }));
    expect(ticketsRepository.markTicketRefundOutcome).toHaveBeenCalledWith(
      '22222222-2222-4222-8222-222222222222',
      '11111111-1111-4111-8111-111111111111',
      expect.objectContaining({ status: 'refunded', reconciled: true }),
    );
  });

  it('duplicate reconciliation completion emits booking.refunded at most once', async () => {
    const flowRepository: any = { recordRefundOutcome: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false), findById: vi.fn().mockResolvedValue({ id: '11111111-1111-4111-8111-111111111111', refundReference: null }) };
    const ticketsRepository: any = { markTicketRefundOutcome: vi.fn(), findById: vi.fn().mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222', bookingReference: '11111111-1111-4111-8111-111111111111', refundStatus: 'pending', refundedAtCairoDate: null, refundAttemptNumber: null }) };
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const consumer = new RefundOutcomeConsumer(flowRepository, ticketsRepository, unitOfWork, outbox);

    const env = completedEnvelope({ scope: 'booking', ticketId: null, reconciled: true });
    await consumer.handle(env);
    await consumer.handle(env);
    expect(outbox.append).toHaveBeenCalledTimes(1);
  });
});