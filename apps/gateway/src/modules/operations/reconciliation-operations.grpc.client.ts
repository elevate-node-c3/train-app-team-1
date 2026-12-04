import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Metadata } from '@grpc/grpc-js';
import { ClsService } from 'nestjs-cls';
import { firstValueFrom, timeout, type Observable } from 'rxjs';
import {
  createGrpcMetadataWithCaller,
  grpcStatusException,
  refusalHttpExceptionFrom,
} from '@app/common';
import type {
  GetReconciliationReportRequest,
  GetReconciliationReportResponse,
  GetSagaSweepReportRequest,
  GetSagaSweepReportResponse,
  ListParkedSagasRequest,
  ListParkedSagasResponse,
  RunReconciliationRequest,
  RunReconciliationResponse,
  RunSagaSweepRequest,
  RunSagaSweepResponse,
  UnparkSagaRequest,
  UnparkSagaResponse,
} from '@app/contracts';

import {
  BOOKING_OPERATIONS_GRPC_CLIENT,
  type BookingOperationsGrpcClient,
} from './types/reconciliation-operations.types.js';
import {
  PAYMENT_OPERATIONS_GRPC_CLIENT,
  type PaymentOperationsGrpcClient,
} from './types/refund-operations.types.js';

export const RECONCILE_SWEEP_CALL_TIMEOUT_MS = 30_000;
const TIMEOUT_GRACE_MS = 500;

@Injectable()
export class ReconciliationOperationsGrpcClientService {
  private readonly logger = new Logger(
    ReconciliationOperationsGrpcClientService.name,
  );

  constructor(
    @Inject(PAYMENT_OPERATIONS_GRPC_CLIENT)
    private readonly paymentClient: PaymentOperationsGrpcClient,
    @Inject(BOOKING_OPERATIONS_GRPC_CLIENT)
    private readonly bookingClient: BookingOperationsGrpcClient,
    private readonly cls: ClsService,
  ) {}

  runReconciliation(
    request: RunReconciliationRequest,
  ): Promise<RunReconciliationResponse> {
    return this.call((metadata, options) =>
      this.paymentClient.runReconciliation(request, metadata, options),
    );
  }

  getReconciliationReport(
    request: GetReconciliationReportRequest,
  ): Promise<GetReconciliationReportResponse> {
    return this.call((metadata, options) =>
      this.paymentClient.getReconciliationReport(request, metadata, options),
    );
  }

  runSagaSweep(request: RunSagaSweepRequest): Promise<RunSagaSweepResponse> {
    return this.call((metadata, options) =>
      this.bookingClient.runSagaSweep(request, metadata, options),
    );
  }

  listParkedSagas(
    request: ListParkedSagasRequest,
  ): Promise<ListParkedSagasResponse> {
    return this.call((metadata, options) =>
      this.bookingClient.listParkedSagas(request, metadata, options),
    );
  }

  unparkSaga(request: UnparkSagaRequest): Promise<UnparkSagaResponse> {
    return this.call((metadata, options) =>
      this.bookingClient.unparkSaga(request, metadata, options),
    );
  }

  getSagaSweepReport(
    request: GetSagaSweepReportRequest,
  ): Promise<GetSagaSweepReportResponse> {
    return this.call((metadata, options) =>
      this.bookingClient.getSagaSweepReport(request, metadata, options),
    );
  }

  private async call<T>(
    invoke: (metadata: Metadata, options: { deadline: number }) => Observable<T>,
  ): Promise<T> {
    const metadata = createGrpcMetadataWithCaller(this.cls);
    const deadline = Date.now() + RECONCILE_SWEEP_CALL_TIMEOUT_MS;
    try {
      return await firstValueFrom(
        invoke(metadata, { deadline }).pipe(
          timeout(RECONCILE_SWEEP_CALL_TIMEOUT_MS + TIMEOUT_GRACE_MS),
        ),
      );
    } catch (error: unknown) {
      const refusal = refusalHttpExceptionFrom(error);
      if (refusal) throw refusal;
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'number') {
        this.logger.warn(`Operations RPC failed with gRPC status ${code}`);
        throw grpcStatusException(code);
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw grpcStatusException(4);
      }
      throw error;
    }
  }
}
