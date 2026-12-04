// Import first: the SDK patches libraries as they load.
import '@app/common/tracing/tracing.js';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { setupApp, validateEnv } from '@app/common';
import { notificationEnvSchema } from './config/env.schema.js';
import {
  DEAD_LETTER_PACKAGE_NAME,
  getDeadLetterProtoPath,
  getHealthProtoPath,
  getNotificationProtoPath,
  HEALTH_PACKAGE_NAME,
  NOTIFICATION_PACKAGE_NAME,
} from '@app/contracts';
import { NotificationModule } from './notification.module.js';

// Reject invalid configuration before Nest starts.
validateEnv(notificationEnvSchema, process.env, 'notification');

async function bootstrap() {
  const app = await NestFactory.create(NotificationModule, {
    bufferLogs: true,
  });

  const grpcPort = process.env.GRPC_PORT || 50051;
  app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      package: [
        HEALTH_PACKAGE_NAME,
        NOTIFICATION_PACKAGE_NAME,
        DEAD_LETTER_PACKAGE_NAME,
      ],
      protoPath: [
        getHealthProtoPath(),
        getNotificationProtoPath(),
        getDeadLetterProtoPath(),
      ],
      url: `0.0.0.0:${grpcPort}`,
      loader: { enums: String, arrays: true },
    },
  });

  await app.startAllMicroservices();
  setupApp(app);
  await app.listen(process.env.PORT ?? 3000);
}

bootstrap().catch((error: unknown) => {
  console.error('notification failed to start', error);
  process.exit(1);
});
