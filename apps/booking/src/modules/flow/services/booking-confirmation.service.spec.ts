import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BookingDraftEntity } from '../../draft/entities/booking-draft.entity.js';
import { BookingConfirmationService } from './booking-confirmation.service.js';
import type { FlowGrpcClientsService } from './flow-grpc-clients.service.js';
import { TicketIssuerService } from './ticket-issuer.service.js';
import { BookingFlowFault } from '../booking-flow-error.js';

function draft(overrides: Partial<BookingDraftEntity> = {}): BookingDraftEntity {
  return {
    id: 'draft-1',
    userId: 'user-1',
    flowState: 'refunding',
    status: 'PENDING',
    sagaStep: 'refunding',
    settlementOutcome: 'no_seats',
    totalPiastres: 6955,
    paymentReference: 'payref',
    chargeCancelled: false,
    holdId: null,
    holdReleased: false,
    correlationId: 'corr-1',
    ...overrides,
  } as unknown as BookingDraftEntity;
}

describe('BookingConfirmationService.payRefund (async)', () => {
  it('PENDING: calls refundCharge with full amount + accountId, marks pending, does not wait for Stripe', async () => {
    const repository: any = {
      findById: vi.fn().mockResolvedValue(draft()),
      markRefundPending: vi.fn().mockResolvedValue(true),
      recordRefundOutcome: vi.fn(),
      markHoldReleased: vi.fn(),
    };
    const payment = {
      refundCharge: vi.fn().mockResolvedValue({
        status: 'PENDING',
        refundId: 'r-1',
        amountPiastres: 6955,
        failureCode: '',
        refundedAtCairoDate: '',
      }),
      releaseHold: vi.fn(),
    };
    const clients = { refundCharge: payment.refundCharge, releaseHold: payment.releaseHold } as unknown as FlowGrpcClientsService;
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const service = new BookingConfirmationService(repository, clients, new TicketIssuerService({} as any), unitOfWork, outbox);

    await service.run('draft-1');

    expect(payment.refundCharge).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingReference: 'draft-1',
        amountPiastres: 6955,
        accountId: 'user-1',
        idempotencyKey: 'booking:draft-1:refund',
      }),
      'corr-1',
    );
    expect(repository.markRefundPending).toHaveBeenCalledWith('draft-1', 'r-1');
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('ALREADY_PENDING: marks pending, no outbox', async () => {
    const repository: any = {
      findById: vi.fn().mockResolvedValue(draft()),
      markRefundPending: vi.fn().mockResolvedValue(true),
      recordRefundOutcome: vi.fn(),
      markHoldReleased: vi.fn(),
    };
    const payment = {
      refundCharge: vi.fn().mockResolvedValue({
        status: 'ALREADY_PENDING',
        refundId: 'r-1',
        amountPiastres: 6955,
        failureCode: '',
        refundedAtCairoDate: '',
      }),
      releaseHold: vi.fn(),
    };
    const clients = { refundCharge: payment.refundCharge, releaseHold: payment.releaseHold } as unknown as FlowGrpcClientsService;
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const service = new BookingConfirmationService(repository, clients, new TicketIssuerService({} as any), unitOfWork, outbox);

    await service.run('draft-1');

    expect(repository.markRefundPending).toHaveBeenCalledWith('draft-1', 'r-1');
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('REFUNDED: records outcome and emits booking.refunded once', async () => {
    const repository: any = {
      findById: vi.fn().mockResolvedValue(draft()),
      markRefundPending: vi.fn(),
      recordRefundOutcome: vi.fn().mockResolvedValue(true),
      markHoldReleased: vi.fn(),
    };
    const payment = {
      refundCharge: vi.fn().mockResolvedValue({
        status: 'REFUNDED',
        refundId: 'r-1',
        amountPiastres: 6955,
        failureCode: '',
        refundedAtCairoDate: '2026-01-02',
      }),
      releaseHold: vi.fn(),
    };
    const clients = { refundCharge: payment.refundCharge, releaseHold: payment.releaseHold } as unknown as FlowGrpcClientsService;
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const service = new BookingConfirmationService(repository, clients, new TicketIssuerService({} as any), unitOfWork, outbox);

    await service.run('draft-1');

    expect(repository.recordRefundOutcome).toHaveBeenCalledWith(
      expect.anything(),
      'draft-1',
      expect.objectContaining({ status: 'refunded', refundedAtCairoDate: '2026-01-02' }),
    );
    expect(outbox.append).toHaveBeenCalledTimes(1);
  });

  it('REFUNDED with amount mismatch throws', async () => {
    const repository: any = {
      findById: vi.fn().mockResolvedValue(draft()),
      markRefundPending: vi.fn(),
      recordRefundOutcome: vi.fn(),
      markHoldReleased: vi.fn(),
    };
    const payment = {
      refundCharge: vi.fn().mockResolvedValue({
        status: 'REFUNDED',
        refundId: 'r-1',
        amountPiastres: 1000,
        failureCode: '',
        refundedAtCairoDate: '2026-01-02',
      }),
      releaseHold: vi.fn(),
    };
    const clients = { refundCharge: payment.refundCharge, releaseHold: payment.releaseHold } as unknown as FlowGrpcClientsService;
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const service = new BookingConfirmationService(repository, clients, new TicketIssuerService({} as any), unitOfWork, outbox);

    await expect(service.run('draft-1')).rejects.toBeInstanceOf(BookingFlowFault);
  });

  it('NOT_REFUNDABLE records failure and does not emit booking.refunded', async () => {
    const repository: any = {
      findById: vi.fn().mockResolvedValue(draft()),
      markRefundPending: vi.fn(),
      recordRefundOutcome: vi.fn().mockResolvedValue(true),
      markHoldReleased: vi.fn(),
    };
    const payment = {
      refundCharge: vi.fn().mockResolvedValue({
        status: 'NOT_REFUNDABLE',
        refundId: 'r-1',
        amountPiastres: 0,
        failureCode: 'REFUND_LIMIT_EXCEEDED',
        refundedAtCairoDate: '',
      }),
      releaseHold: vi.fn(),
    };
    const clients = { refundCharge: payment.refundCharge, releaseHold: payment.releaseHold } as unknown as FlowGrpcClientsService;
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const service = new BookingConfirmationService(repository, clients, new TicketIssuerService({} as any), unitOfWork, outbox);

    await service.run('draft-1');

    expect(repository.recordRefundOutcome).toHaveBeenCalledWith(
      expect.anything(),
      'draft-1',
      expect.objectContaining({ status: 'failed', failureCode: 'REFUND_LIMIT_EXCEEDED' }),
    );
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('missing charge throws RESOURCE_NOT_FOUND? Actually refundCharge throws', async () => {
    const repository: any = {
      findById: vi.fn().mockResolvedValue(draft()),
      markRefundPending: vi.fn(),
      recordRefundOutcome: vi.fn(),
      markHoldReleased: vi.fn(),
    };
    const payment = {
      refundCharge: vi.fn().mockRejectedValue(new Error('RESOURCE_NOT_FOUND')),
      releaseHold: vi.fn(),
    };
    const clients = { refundCharge: payment.refundCharge, releaseHold: payment.releaseHold } as unknown as FlowGrpcClientsService;
    const unitOfWork: any = { withTransaction: vi.fn(async (fn: any) => fn({})) };
    const outbox: any = { append: vi.fn() };
    const service = new BookingConfirmationService(repository, clients, new TicketIssuerService({} as any), unitOfWork, outbox);

    await expect(service.run('draft-1')).rejects.toThrow();
  });
});