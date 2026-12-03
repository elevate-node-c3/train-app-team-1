import { Injectable } from '@nestjs/common';
import { RefundOperationsGrpcClientService } from '../refund-operations.grpc.client.js';
import type { ListFailedRefundsResponse, RetryRefundResponse } from '@app/contracts';

@Injectable()
export class RefundOperationsService {
  constructor(private readonly client: RefundOperationsGrpcClientService) {}

  async listFailedRefunds(limit?: number): Promise<ListFailedRefundsResponse> {
    return this.client.listFailedRefunds({ limit: limit ?? 50 });
  }

  async retryRefund(refundId: string, idempotencyKey: string): Promise<RetryRefundResponse> {
    return this.client.retryRefund({ refundId }, idempotencyKey);
  }
}