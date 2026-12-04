import { Module } from '@nestjs/common';
import { HealthRegistryModule } from '@app/common/health/health-registry.module.js';
import { AmqpClientService } from './amqp-client.service.js';
import { AmqpHealthContributor } from './amqp-health.contributor.js';
import { DEAD_LETTER_STORE } from './consumer/dead-letter.port.js';
import { TypeOrmDeadLetterStore } from './consumer/typeorm-dead-letter.store.js';

@Module({
  imports: [HealthRegistryModule],
  providers: [
    AmqpClientService,
    AmqpHealthContributor,
    TypeOrmDeadLetterStore,
    { provide: DEAD_LETTER_STORE, useExisting: TypeOrmDeadLetterStore },
  ],
  exports: [AmqpClientService, TypeOrmDeadLetterStore, DEAD_LETTER_STORE],
})
export class MessagingModule {}
