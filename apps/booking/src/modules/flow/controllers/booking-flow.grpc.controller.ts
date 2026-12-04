import { randomUUID } from 'node:crypto';
import { Controller, Optional, UseInterceptors, UsePipes } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { ClsService } from 'nestjs-cls';
import {
  CORRELATION_ID_KEY,
  createGrpcValidationPipe,
  GrpcCorrelationInterceptor,
} from '@app/common';
import {
  BOOKING_SERVICE_NAME,
  type BookingResponse,
  type GetReconciliationSnapshotRequest,
  type GetReconciliationSnapshotResponse,
  type GetSagaSweepReportRequest,
  type GetSagaSweepReportResponse,
  type GetTripCancellationProgressRequest,
  type GetTripCancellationProgressResponse,
  type ListParkedSagasRequest,
  type ListParkedSagasResponse,
  type ReconcilePaidBookingRequest,
  type ReconcilePaidBookingResponse,
  type RunSagaSweepRequest,
  type RunSagaSweepResponse,
  type UnparkSagaRequest,
  type UnparkSagaResponse,
} from '@app/contracts';

import {
  ContinueBookingRequestDto,
  ContinueToPaymentRequestDto,
  SubmitBookingRequestDto,
} from '../dto/booking-flow-request.dto.js';

import { BookingFlowService } from '../services/booking-flow.service.js';
import { BookingReconciliationService } from '../services/booking-reconciliation.service.js';
import { BookingSagaSweeperService } from '../services/booking-saga-sweeper.service.js';
import { TripDisruptionService } from '../services/trip-disruption.service.js';
import { toRpcException } from '../to-rpc-exception.js';

/** Transport only: every refusal becomes a status in one place. */
@Controller()
@UseInterceptors(GrpcCorrelationInterceptor)
@UsePipes(createGrpcValidationPipe())
export class BookingFlowGrpcController {
  constructor(
    private readonly flow: BookingFlowService,
    private readonly disruption: TripDisruptionService,
    private readonly reconciliation: BookingReconciliationService,
    private readonly sweeper: BookingSagaSweeperService,
    @Optional() private readonly cls?: ClsService,
  ) {}

  @GrpcMethod(BOOKING_SERVICE_NAME, 'SubmitBooking')
  async submitBooking(
    request: SubmitBookingRequestDto,
  ): Promise<BookingResponse> {
    try {
      return await this.flow.submit(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'AcceptTerms')
  async acceptTerms(
    request: ContinueBookingRequestDto,
  ): Promise<BookingResponse> {
    try {
      return await this.flow.acceptTerms(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'ContinueToPayment')
  async continueToPayment(
    request: ContinueToPaymentRequestDto,
  ): Promise<BookingResponse> {
    try {
      return await this.flow.continueToPayment(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'AbandonBooking')
  async abandonBooking(
    request: ContinueBookingRequestDto,
  ): Promise<BookingResponse> {
    try {
      return await this.flow.abandon(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'GetBooking')
  async getBooking(
    request: ContinueBookingRequestDto,
  ): Promise<BookingResponse> {
    try {
      return await this.flow.get(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'GetTripCancellationProgress')
  async getTripCancellationProgress(
    request: GetTripCancellationProgressRequest,
  ): Promise<GetTripCancellationProgressResponse> {
    try {
      return await this.disruption.getCancellationProgress(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'GetReconciliationSnapshot')
  async getReconciliationSnapshot(
    request: GetReconciliationSnapshotRequest,
  ): Promise<GetReconciliationSnapshotResponse> {
    try {
      return await this.reconciliation.getReconciliationSnapshot(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'ReconcilePaidBooking')
  async reconcilePaidBooking(
    request: ReconcilePaidBookingRequest,
  ): Promise<ReconcilePaidBookingResponse> {
    try {
      return await this.reconciliation.reconcilePaidBooking(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'RunSagaSweep')
  async runSagaSweep(
    request: RunSagaSweepRequest,
  ): Promise<RunSagaSweepResponse> {
    try {
      const correlationId =
        this.cls?.get<string>(CORRELATION_ID_KEY) ?? randomUUID();
      return await this.sweeper.sweepManual({
        actorAccountId: request.actorAccountId,
        correlationId,
      });
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'ListParkedSagas')
  async listParkedSagas(
    request: ListParkedSagasRequest,
  ): Promise<ListParkedSagasResponse> {
    try {
      return await this.sweeper.listParked(request.limit);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'UnparkSaga')
  async unparkSaga(request: UnparkSagaRequest): Promise<UnparkSagaResponse> {
    try {
      const correlationId =
        this.cls?.get<string>(CORRELATION_ID_KEY) ?? randomUUID();
      return await this.sweeper.unpark(request, correlationId);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(BOOKING_SERVICE_NAME, 'GetSagaSweepReport')
  async getSagaSweepReport(
    request: GetSagaSweepReportRequest,
  ): Promise<GetSagaSweepReportResponse> {
    try {
      return await this.sweeper.getReport(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }
}
