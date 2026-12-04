import { Injectable } from '@nestjs/common';
import type {
  GetReconciliationReportRequest,
  GetReconciliationReportResponse,
  GetSagaSweepReportResponse,
  ListParkedSagasResponse,
  RunReconciliationResponse,
  RunSagaSweepResponse,
  UnparkSagaResponse,
} from '@app/contracts';

import { ReconciliationOperationsGrpcClientService } from '../reconciliation-operations.grpc.client.js';

export interface UnifiedOperationsReport {
  reconciliation: GetReconciliationReportResponse;
  sweeps: GetSagaSweepReportResponse;
}

@Injectable()
export class ReconciliationOperationsService {
  constructor(
    private readonly client: ReconciliationOperationsGrpcClientService,
  ) {}

  runReconciliation(
    window: 'recent' | 'daily' | undefined,
    actorAccountId: string,
  ): Promise<RunReconciliationResponse> {
    return this.client.runReconciliation({
      window: window ?? 'recent',
      actorAccountId,
    });
  }

  async getReport(
    query: GetReconciliationReportRequest,
  ): Promise<UnifiedOperationsReport> {
    const [reconciliation, sweeps] = await Promise.all([
      this.client.getReconciliationReport(query),
      this.client.getSagaSweepReport({
        fromIso: query.fromIso,
        toIso: query.toIso,
        action: query.action,
        actorType: query.actorType,
        limit: query.limit,
      }),
    ]);
    return { reconciliation, sweeps };
  }

  runSagaSweep(actorAccountId: string): Promise<RunSagaSweepResponse> {
    return this.client.runSagaSweep({ actorAccountId });
  }

  listParkedSagas(limit?: number): Promise<ListParkedSagasResponse> {
    return this.client.listParkedSagas({ limit: limit ?? 100 });
  }

  unparkSaga(
    targetId: string,
    targetType: 'booking_draft' | 'trip_cancellation_run' | undefined,
    actorAccountId: string,
  ): Promise<UnparkSagaResponse> {
    return this.client.unparkSaga({
      targetId,
      targetType: targetType ?? '',
      actorAccountId,
    });
  }
}
