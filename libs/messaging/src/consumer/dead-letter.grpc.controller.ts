import { Controller, UseInterceptors } from '@nestjs/common';
import { GrpcMethod } from '@nestjs/microservices';
import { ClsService } from 'nestjs-cls';
import { CORRELATION_ID_KEY } from '@app/common/correlation/correlation.constants.js';
import { GrpcCorrelationInterceptor } from '@app/common/correlation/grpc-correlation.interceptor.js';
import { toRpcException } from '@app/common/errors/to-rpc-exception.js';
import {
  DEAD_LETTER_SERVICE_NAME,
  type ListDeadLettersRequest,
  type ListDeadLettersResponse,
  type ReplayDeadLetterQueueRequest,
  type ReplayDeadLetterQueueResponse,
  type ReplayDeadLetterRequest,
  type ReplayDeadLetterResponse,
} from '@app/contracts';
import { DeadLetterAdminService } from './dead-letter-admin.service.js';

@Controller()
@UseInterceptors(GrpcCorrelationInterceptor)
export class DeadLetterGrpcController {
  constructor(
    private readonly admin: DeadLetterAdminService,
    private readonly cls: ClsService,
  ) {}

  @GrpcMethod(DEAD_LETTER_SERVICE_NAME, 'ListDeadLetters')
  async listDeadLetters(
    request: ListDeadLettersRequest,
  ): Promise<ListDeadLettersResponse> {
    try {
      return await this.admin.list(request);
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(DEAD_LETTER_SERVICE_NAME, 'ReplayDeadLetter')
  async replayDeadLetter(
    request: ReplayDeadLetterRequest,
  ): Promise<ReplayDeadLetterResponse> {
    try {
      const correlationId = this.cls.get<string>(CORRELATION_ID_KEY);
      return await this.admin.replayOne(
        request.id,
        request.actorAccountId,
        correlationId,
      );
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }

  @GrpcMethod(DEAD_LETTER_SERVICE_NAME, 'ReplayDeadLetterQueue')
  async replayDeadLetterQueue(
    request: ReplayDeadLetterQueueRequest,
  ): Promise<ReplayDeadLetterQueueResponse> {
    try {
      const correlationId = this.cls.get<string>(CORRELATION_ID_KEY);
      return await this.admin.replayQueue(
        request.queueName,
        request.actorAccountId,
        correlationId,
      );
    } catch (error: unknown) {
      throw toRpcException(error);
    }
  }
}
