import { Module } from '@nestjs/common';
import {
  ClientsModule,
  Transport,
  type ClientGrpc,
} from '@nestjs/microservices';
import {
  BOOKING_PACKAGE_NAME,
  BOOKING_SERVICE_NAME,
  CATALOG_PACKAGE_NAME,
  CATALOG_SERVICE_NAME,
  DEAD_LETTER_PACKAGE_NAME,
  DEAD_LETTER_SERVICE_NAME,
  getBookingProtoPath,
  getCatalogProtoPath,
  getDeadLetterProtoPath,
  PAYMENT_PACKAGE_NAME,
  PAYMENT_SERVICE_NAME,
  getPaymentProtoPath,
} from '@app/contracts';

import { downstreamGrpcUrlsFromEnv } from '../../config/grpc-settings.js';
import { DeadLetterOperationsGrpcClientService } from './dead-letter-operations.grpc.client.js';
import { OperationsController } from './operations.controller.js';
import { OperationsGrpcClientService } from './operations.grpc.client.js';
import { ReconciliationOperationsGrpcClientService } from './reconciliation-operations.grpc.client.js';
import { DeadLetterOperationsService } from './services/dead-letter-operations.service.js';
import { OperationsService } from './services/operations.service.js';
import { ReconciliationOperationsService } from './services/reconciliation-operations.service.js';
import { RefundOperationsGrpcClientService } from './refund-operations.grpc.client.js';
import { RefundOperationsService } from './services/refund-operations.service.js';
import {
  OPERATIONS_GRPC_CLIENT,
  type OperationsGrpcClient,
} from './types/operations.types.js';
import {
  BOOKING_OPERATIONS_GRPC_CLIENT,
  DEAD_LETTER_GRPC_CLIENTS,
  REMOTE_DEAD_LETTER_SERVICES,
  type DeadLetterGrpcClientMap,
} from './types/reconciliation-operations.types.js';
import {
  PAYMENT_OPERATIONS_GRPC_CLIENT,
} from './types/refund-operations.types.js';

const OPERATIONS_CLIENT = 'OPERATIONS_GRPC';
const BOOKING_OPERATIONS_CLIENT = 'BOOKING_OPERATIONS_GRPC';
const dlqClientToken = (service: (typeof REMOTE_DEAD_LETTER_SERVICES)[number]) =>
  `DLQ_${service.toUpperCase()}_GRPC`;

/** Separate clients keep operations and search independent; use matching loader options. */
@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: OPERATIONS_CLIENT,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: CATALOG_PACKAGE_NAME,
            protoPath: getCatalogProtoPath(),
            url: downstreamGrpcUrlsFromEnv().catalog,
            loader: {
              enums: String,
              arrays: true,
            },
          },
        }),
      },
      {
        name: 'PAYMENT_OPERATIONS_GRPC',
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: PAYMENT_PACKAGE_NAME,
            protoPath: getPaymentProtoPath(),
            url: downstreamGrpcUrlsFromEnv().payment,
            loader: { enums: String, arrays: true },
          },
        }),
      },
      {
        name: BOOKING_OPERATIONS_CLIENT,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: BOOKING_PACKAGE_NAME,
            protoPath: getBookingProtoPath(),
            url: downstreamGrpcUrlsFromEnv().booking,
            loader: { enums: String, arrays: true },
          },
        }),
      },
      ...REMOTE_DEAD_LETTER_SERVICES.map((service) => ({
        name: dlqClientToken(service),
        useFactory: () => ({
          transport: Transport.GRPC as const,
          options: {
            package: DEAD_LETTER_PACKAGE_NAME,
            protoPath: getDeadLetterProtoPath(),
            url: downstreamGrpcUrlsFromEnv()[service],
            loader: { enums: String, arrays: true },
          },
        }),
      })),
    ]),
  ],
  controllers: [OperationsController],
  providers: [
    {
      provide: OPERATIONS_GRPC_CLIENT,
      inject: [OPERATIONS_CLIENT],
      useFactory: (client: ClientGrpc) =>
        client.getService<OperationsGrpcClient>(CATALOG_SERVICE_NAME),
    },
    {
      provide: PAYMENT_OPERATIONS_GRPC_CLIENT,
      inject: ['PAYMENT_OPERATIONS_GRPC'],
      useFactory: (client: ClientGrpc) =>
        client.getService(PAYMENT_SERVICE_NAME),
    },
    {
      provide: BOOKING_OPERATIONS_GRPC_CLIENT,
      inject: [BOOKING_OPERATIONS_CLIENT],
      useFactory: (client: ClientGrpc) =>
        client.getService(BOOKING_SERVICE_NAME),
    },
    {
      provide: DEAD_LETTER_GRPC_CLIENTS,
      inject: REMOTE_DEAD_LETTER_SERVICES.map(dlqClientToken),
      useFactory: (...clients: ClientGrpc[]): DeadLetterGrpcClientMap => {
        const map = {} as DeadLetterGrpcClientMap;
        REMOTE_DEAD_LETTER_SERVICES.forEach((service, index) => {
          map[service] = clients[index].getService(DEAD_LETTER_SERVICE_NAME);
        });
        return map;
      },
    },
    OperationsGrpcClientService,
    OperationsService,
    RefundOperationsGrpcClientService,
    RefundOperationsService,
    ReconciliationOperationsGrpcClientService,
    ReconciliationOperationsService,
    DeadLetterOperationsGrpcClientService,
    DeadLetterOperationsService,
  ],
})
export class OperationsModule {}
