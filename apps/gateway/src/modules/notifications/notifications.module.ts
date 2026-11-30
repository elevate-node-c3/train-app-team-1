import { Module } from '@nestjs/common';
import {
  ClientsModule,
  Transport,
  type ClientGrpc,
} from '@nestjs/microservices';
import {
  NOTIFICATION_PACKAGE_NAME,
  NOTIFICATION_SERVICE_NAME,
  getNotificationProtoPath,
} from '@app/contracts';

import { downstreamGrpcUrlsFromEnv } from '../../config/grpc-settings.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsGrpcClientService } from './notifications.grpc.client.js';
import {
  NOTIFICATIONS_GRPC_CLIENT,
  type NotificationsGrpcClient,
} from './notifications.types.js';

const NOTIFICATIONS_GRPC = 'NOTIFICATIONS_GRPC';

@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: NOTIFICATIONS_GRPC,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: NOTIFICATION_PACKAGE_NAME,
            protoPath: getNotificationProtoPath(),
            url: downstreamGrpcUrlsFromEnv().notification,
            loader: { enums: String, arrays: true },
          },
        }),
      },
    ]),
  ],
  controllers: [NotificationsController],
  providers: [
    {
      provide: NOTIFICATIONS_GRPC_CLIENT,
      inject: [NOTIFICATIONS_GRPC],
      useFactory: (client: ClientGrpc) =>
        client.getService<NotificationsGrpcClient>(NOTIFICATION_SERVICE_NAME),
    },
    NotificationsGrpcClientService,
  ],
})
export class NotificationsModule {}

