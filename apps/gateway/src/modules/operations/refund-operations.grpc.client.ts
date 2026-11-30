import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { firstValueFrom, timeout, type Observable } from 'rxjs';
import type { Metadata } from '@grpc/grpc-js';
import { createGrpcMetadataWithCaller, grpcStatusException } from '@app/common';
import {
  type ListFailedRefundsResponse,
  type RetryRefundResponse,
  type ListFailedRefundsRequest,
  type RetryRefundRequest,
} from '@app/contracts';
import {
  PAYMENT_OPERATIONS_GRPC_CLIENT,
  type PaymentOperationsGrpcClient,
} from './types/refund-operations.types.js';

export const REFUND_OPERATIONS_CALL_TIMEOUT_MS = 5000;
const TIMEOUT_GRACE_MS = 250;

@Injectable()
export class RefundOperationsGrpcClientService {
  private readonly logger = new Logger(RefundOperationsGrpcClientService.name);

  constructor(
    @Inject(PAYMENT_OPERATIONS_GRPC_CLIENT) private readonly client: PaymentOperationsGrpcClient,
    private readonly cls: ClsService,
  ) {}

  async listFailedRefunds(request: ListFailedRefundsRequest): Promise<ListFailedRefundsResponse> {
    return this.call(undefined, (client, metadata, options) =>
      client.listFailedRefunds(request, metadata, options),
    );
  }

  async retryRefund(request: RetryRefundRequest, idempotencyKey: string): Promise<RetryRefundResponse> {
    return this.call(idempotencyKey, (client, metadata, options) =>
      client.retryRefund(request, metadata, options),
    );
  }

  private async call<T>(
    idempotencyKey: string | undefined,
    invoke: (client: any, metadata: Metadata, options: { deadline: number }) => Observable<T>,
  ): Promise<T> {
    const metadata = createGrpcMetadataWithCaller(this.cls);
    if (idempotencyKey) {
      metadata.set('idempotency-key', idempotencyKey);
    }
    const deadline = Date.now() + REFUND_OPERATIONS_CALL_TIMEOUT_MS;
    try {
      return await firstValueFrom(
        invoke(this.client, metadata, { deadline }).pipe(
          timeout(REFUND_OPERATIONS_CALL_TIMEOUT_MS + TIMEOUT_GRACE_MS),
        ),
      );
    } catch (error: unknown) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'number') throw grpcStatusException(code);
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw grpcStatusException(4);
      }
      throw error;
    }
  }
}