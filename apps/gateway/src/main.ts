// Import first: the SDK patches libraries as they load.
import '@app/common/tracing/tracing.js';
import { NestFactory } from '@nestjs/core';
import { setupApp, validateEnv } from '@app/common';
import { gatewayEnvSchema } from './config/env.schema.js';
import { GatewayModule } from './gateway.module.js';

// Reject invalid configuration before Nest starts.
validateEnv(gatewayEnvSchema, process.env, 'gateway');

async function bootstrap() {
  const app = await NestFactory.create(GatewayModule, { bufferLogs: true });
  setupApp(app, { apiPrefix: 'api/v1', localizesErrors: true });
  await app.listen(process.env.PORT ?? 3000);
}

bootstrap().catch((error: unknown) => {
  console.error('gateway failed to start', error);
  process.exit(1);
});
