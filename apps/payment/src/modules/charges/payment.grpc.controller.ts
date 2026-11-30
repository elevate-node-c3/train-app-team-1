import { Controller, UseInterceptors, UsePipes } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import {
  createGrpcValidationPipe,
  GrpcCorrelationInterceptor,
  toRpcException,
} from '@app/common';
import {
  PAYMENT_SERVICE_NAME,
  type CancelChargeResponse,
  type RefundChargeResponse,
  type StartChargeResponse,
} from '@app/contracts';
import {
  CancelChargeRequestDto,
  RefundChargeRequestDto,
  StartChargeRequestDto,
} from './dto/charge-request.dto.js';
import {
  ListFailedRefundsRequestDto,
  RetryRefundRequestDto,
} from './dto/refund-operations.dto.js';
import { PaymentDoubleService } from './services/payment-double.service.js';
import { RefundService } from './services/refund.service.js';
import { RefundOperationsService } from './operations/refund-operations.service.js';

@Controller()
@UseInterceptors(GrpcCorrelationInterceptor)
@UsePipes(createGrpcValidationPipe())
export class PaymentGrpcController {
  constructor(
    private readonly payment: PaymentDoubleService,
    private readonly refundService: RefundService,
    private readonly refundOps: RefundOperationsService,
  ) {}

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'StartCharge')
  async startCharge(
    request: StartChargeRequestDto,
  ): Promise<StartChargeResponse> {
    try {
      return await this.payment.start(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'CancelCharge')
  async cancelCharge(
    request: CancelChargeRequestDto,
  ): Promise<CancelChargeResponse> {
    try {
      return await this.payment.cancel(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'RefundCharge')
  async refundCharge(
    request: RefundChargeRequestDto,
  ): Promise<RefundChargeResponse> {
    try {
      return await this.refundService.refundCharge(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'ListFailedRefunds')
  async listFailedRefunds(
    request: ListFailedRefundsRequestDto,
  ): Promise<any> {
    try {
      return await this.refundOps.listFailed(request.limit ?? 50);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'RetryRefund')
  async retryRefund(
    request: RetryRefundRequestDto,
    metadata: any,
  ): Promise<any> {
    const idempotencyKey =
      metadata?.get?.('idempotency-key')?.[0] ??
      metadata?.get?.('idempotency-key') ??
      '';
    try {
      return await this.refundOps.retry(request.refundId, String(idempotencyKey));
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }
}
