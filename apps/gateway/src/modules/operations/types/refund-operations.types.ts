import type { PaymentGrpcService } from '@app/contracts';

export const PAYMENT_OPERATIONS_GRPC_CLIENT = 'PAYMENT_OPERATIONS_GRPC_CLIENT';
export type PaymentOperationsGrpcClient = Pick<
  PaymentGrpcService,
  | 'listFailedRefunds'
  | 'retryRefund'
  | 'runReconciliation'
  | 'getReconciliationReport'
>;