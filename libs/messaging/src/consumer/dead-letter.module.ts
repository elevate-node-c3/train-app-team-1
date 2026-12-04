import { DynamicModule, Global, Module } from '@nestjs/common';
import { MessagingModule } from '../messaging.module.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { DeadLetterAdminService } from './dead-letter-admin.service.js';
import { DeadLetterGrpcController } from './dead-letter.grpc.controller.js';
import { DEAD_LETTER_SERVICE_NAME_TOKEN } from './dead-letter.port.js';

export interface DeadLetterAdminModuleOptions {
  exposeGrpc?: boolean;
}

@Global()
@Module({})
export class DeadLetterAdminModule {
  static forService(
    serviceName: string,
    options: DeadLetterAdminModuleOptions = {},
  ): DynamicModule {
    const exposeGrpc = options.exposeGrpc !== false;
    return {
      module: DeadLetterAdminModule,
      imports: [MessagingModule, OutboxModule],
      controllers: exposeGrpc ? [DeadLetterGrpcController] : [],
      providers: [
        { provide: DEAD_LETTER_SERVICE_NAME_TOKEN, useValue: serviceName },
        DeadLetterAdminService,
      ],
      exports: [DeadLetterAdminService],
    };
  }
}
