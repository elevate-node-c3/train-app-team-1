import type { BookingGrpcService, DeadLetterGrpcService } from '@app/contracts';

export const BOOKING_OPERATIONS_GRPC_CLIENT =
  'BOOKING_OPERATIONS_GRPC_CLIENT';

export type BookingOperationsGrpcClient = Pick<
  BookingGrpcService,
  'runSagaSweep' | 'listParkedSagas' | 'unparkSaga' | 'getSagaSweepReport'
>;

export const REMOTE_DEAD_LETTER_SERVICES = [
  'identity',
  'catalog',
  'inventory',
  'booking',
  'payment',
  'notification',
] as const;

export type RemoteDeadLetterServiceName =
  (typeof REMOTE_DEAD_LETTER_SERVICES)[number];

export const ALL_DEAD_LETTER_SERVICES = [
  'gateway',
  ...REMOTE_DEAD_LETTER_SERVICES,
] as const;

export type DeadLetterServiceName = (typeof ALL_DEAD_LETTER_SERVICES)[number];

export const DEAD_LETTER_GRPC_CLIENTS = 'DEAD_LETTER_GRPC_CLIENTS';

export type DeadLetterGrpcClientMap = Record<
  RemoteDeadLetterServiceName,
  DeadLetterGrpcService
>;
