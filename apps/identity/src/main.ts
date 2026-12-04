// Import first: the SDK patches libraries as they load.
import '@app/common/tracing/tracing.js';
import { NestFactory } from '@nestjs/core';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { setupApp, validateEnv } from '@app/common';
import { identityEnvSchema } from './config/env.schema.js';
import {
  DEAD_LETTER_PACKAGE_NAME,
  IDENTITY_PACKAGE_NAME,
  HEALTH_PACKAGE_NAME,
  getDeadLetterProtoPath,
  getIdentityProtoPath,
  getHealthProtoPath,
} from '@app/contracts';
import { IdentityModule } from './identity.module.js';

validateEnv(identityEnvSchema, process.env, 'identity');

async function bootstrap() {
  const app = await NestFactory.create(IdentityModule, { bufferLogs: true });

  const grpcPort = process.env.GRPC_PORT || 50051;
  // Share one gRPC server to avoid binding the port twice.
  app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      package: [
        HEALTH_PACKAGE_NAME,
        IDENTITY_PACKAGE_NAME,
        DEAD_LETTER_PACKAGE_NAME,
      ],
      protoPath: [
        getHealthProtoPath(),
        getIdentityProtoPath(),
        getDeadLetterProtoPath(),
      ],
      url: `0.0.0.0:${grpcPort}`,
    },
  });

  await app.startAllMicroservices();
  setupApp(app);
  await app.listen(process.env.PORT ?? 3000);
}

bootstrap().catch((error: unknown) => {
  console.error('identity failed to start', error);
  process.exit(1);
});
