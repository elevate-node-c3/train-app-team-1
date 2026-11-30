import { STAFF_ROLE_KEY } from '@app/common';
import { ErrorCode } from '@app/contracts';
import { HttpException } from '@nestjs/common';
import { RefundOperationsService } from './services/refund-operations.service.js';
import { describe, expect, it, vi } from 'vitest';
import { OperationsController } from './operations.controller.js';

describe('OperationsController refund endpoints', () => {
  it('listFailedRefunds forwards to the refund service', async () => {
    const refunds: any = { listFailedRefunds: vi.fn().mockResolvedValue({ refunds: [] }) };
    const operations: any = { listAudit: vi.fn() };
    const controller = new OperationsController(operations, refunds);
    await controller.listFailedRefunds('10');
    expect(refunds.listFailedRefunds).toHaveBeenCalledWith(10);
  });

  it('retryRefund forwards refundId and idempotency key', async () => {
    const refunds: any = { retryRefund: vi.fn().mockResolvedValue({ refundId: 'r1', status: 'PENDING', attemptNumber: 2 }) };
    const operations: any = { listAudit: vi.fn() };
    const controller = new OperationsController(operations, refunds);
    await controller.retryRefund('r1', 'idem-key');
    expect(refunds.retryRefund).toHaveBeenCalledWith('r1', 'idem-key');
  });

  it('retryRefund requires idempotency key', async () => {
    const refunds: any = { retryRefund: vi.fn() };
    const operations: any = { listAudit: vi.fn() };
    const controller = new OperationsController(operations, refunds);
    await expect(controller.retryRefund('r1', undefined as any)).rejects.toBeInstanceOf(HttpException);
  });
});