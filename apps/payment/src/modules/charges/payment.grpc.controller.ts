import { Controller, Optional, UseInterceptors, UsePipes } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { ClsService } from 'nestjs-cls';
import {
  CORRELATION_ID_KEY,
  createGrpcValidationPipe,
  GrpcCorrelationInterceptor,
  toRpcException,
} from '@app/common';
import {
  PAYMENT_SERVICE_NAME,
  type CancelChargeResponse,
  type GetReconciliationReportRequest,
  type GetReconciliationReportResponse,
  type GetRefundStatusRequest,
  type GetRefundStatusResponse,
  type RefundChargeResponse,
  type RunReconciliationRequest,
  type RunReconciliationResponse,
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
import { StripeReconciliationService } from './services/stripe-reconciliation.service.js';
import { RefundAttemptRepository } from './repositories/refund-attempt.repository.js';
import { RefundRepository } from './repositories/refund.repository.js';

@Controller()
@UseInterceptors(GrpcCorrelationInterceptor)
@UsePipes(createGrpcValidationPipe())
export class PaymentGrpcController {
  constructor(
    private readonly payment: PaymentDoubleService,
    private readonly refundService: RefundService,
    private readonly refundOps: RefundOperationsService,
    @Optional() private readonly reconciliation?: StripeReconciliationService,
    @Optional() private readonly refundsRepo?: RefundRepository,
    @Optional() private readonly attemptsRepo?: RefundAttemptRepository,
    @Optional() private readonly cls?: ClsService,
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

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'RunReconciliation')
  async runReconciliation(
    request: RunReconciliationRequest,
  ): Promise<RunReconciliationResponse> {
    try {
      const correlationId = this.cls?.get<string>(CORRELATION_ID_KEY);
      const res = await this.reconciliation?.runReconciliation({
        window: request.window,
        actorType: 'operator',
        actorAccountId: request.actorAccountId,
        correlationId,
      });
      if (!res) {
        throw new Error('Reconciliation coordinator unavailable');
      }
      return res;
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'GetReconciliationReport')
  async getReconciliationReport(
    request: GetReconciliationReportRequest,
  ): Promise<GetReconciliationReportResponse> {
    try {
      if (!this.reconciliation) {
        throw new Error('Reconciliation coordinator unavailable');
      }
      return await this.reconciliation.getReport(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(PAYMENT_SERVICE_NAME, 'GetRefundStatus')
  async getRefundStatus(
    request: GetRefundStatusRequest,
  ): Promise<GetRefundStatusResponse> {
    try {
      const refund = await this.refundsRepo?.findStatusByLookup(request);
      if (!refund) {
        return {
          found: false,
          refundId: '',
          status: '',
          amountPiastres: 0,
          refundedAtCairoDate: '',
          failureCode: '',
          attemptNumber: 0,
        };
      }
      const attempt = refund.currentAttemptId
        ? await this.attemptsRepo?.findById(refund.currentAttemptId)
        : null;
      return {
        found: true,
        refundId: refund.id,
        status: refund.status,
        amountPiastres: refund.amountPiastres,
        refundedAtCairoDate: refund.refundedAtCairoDate ?? '',
        failureCode: refund.failureCode ?? '',
        attemptNumber: attempt?.attemptNumber ?? 1,
      };
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }
}
