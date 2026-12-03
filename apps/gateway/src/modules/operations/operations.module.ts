import { Module } from '@nestjs/common';
import {
  ClientsModule,
  Transport,
  type ClientGrpc,
} from '@nestjs/microservices';
import {
  CATALOG_PACKAGE_NAME,
  CATALOG_SERVICE_NAME,
  getCatalogProtoPath,
  PAYMENT_PACKAGE_NAME,
  PAYMENT_SERVICE_NAME,
  getPaymentProtoPath,
} from '@app/contracts';

import { downstreamGrpcUrlsFromEnv } from '../../config/grpc-settings.js';
import { OperationsController } from './operations.controller.js';
import { OperationsGrpcClientService } from './operations.grpc.client.js';
import { OperationsService } from './services/operations.service.js';
import { RefundOperationsGrpcClientService } from './refund-operations.grpc.client.js';
import { RefundOperationsService } from './services/refund-operations.service.js';
import {
  OPERATIONS_GRPC_CLIENT,
  type OperationsGrpcClient,
} from './types/operations.types.js';
import {
  PAYMENT_OPERATIONS_GRPC_CLIENT,
} from './types/refund-operations.types.js';

const OPERATIONS_CLIENT = 'OPERATIONS_GRPC';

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
    OperationsGrpcClientService,
    OperationsService,
    RefundOperationsGrpcClientService,
    RefundOperationsService,
  ],
})
export class OperationsModule {}
