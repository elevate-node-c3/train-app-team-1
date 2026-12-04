import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Metadata } from '@grpc/grpc-js';
import { ClsService } from 'nestjs-cls';
import { firstValueFrom, timeout, type Observable } from 'rxjs';
import {
  CORRELATION_ID_KEY,
  createGrpcMetadataWithCaller,
  grpcStatusException,
  refusalHttpExceptionFrom,
} from '@app/common';
import type {
  ListDeadLettersRequest,
  ListDeadLettersResponse,
  ReplayDeadLetterQueueRequest,
  ReplayDeadLetterQueueResponse,
  ReplayDeadLetterRequest,
  ReplayDeadLetterResponse,
} from '@app/contracts';
import { DeadLetterAdminService } from '@app/messaging';

import {
  DEAD_LETTER_GRPC_CLIENTS,
  type DeadLetterGrpcClientMap,
  type DeadLetterServiceName,
} from './types/reconciliation-operations.types.js';

const DLQ_CALL_TIMEOUT_MS = 10_000;
const TIMEOUT_GRACE_MS = 500;

@Injectable()
export class DeadLetterOperationsGrpcClientService {
  private readonly logger = new Logger(
    DeadLetterOperationsGrpcClientService.name,
  );

  constructor(
    @Inject(DEAD_LETTER_GRPC_CLIENTS)
    private readonly remoteClients: DeadLetterGrpcClientMap,
    private readonly cls: ClsService,
    @Optional()
    @Inject(DeadLetterAdminService)
    private readonly gatewayLocalAdmin?: DeadLetterAdminService,
  ) {}

  async listDeadLetters(
    service: DeadLetterServiceName,
    request: ListDeadLettersRequest,
  ): Promise<ListDeadLettersResponse> {
    if (service === 'gateway') {
      if (!this.gatewayLocalAdmin) {
        return { items: [] };
      }
      return this.gatewayLocalAdmin.list(request);
    }
    const client = this.remoteClients[service];
    return this.call((metadata, options) =>
      client.listDeadLetters(request, metadata, options),
    );
  }

  async replayOne(
    service: DeadLetterServiceName,
    request: ReplayDeadLetterRequest,
  ): Promise<ReplayDeadLetterResponse> {
    if (service === 'gateway') {
      if (!this.gatewayLocalAdmin) {
        throw grpcStatusException(14);
      }
      return this.gatewayLocalAdmin.replayOne(
        request.id,
        request.actorAccountId,
        this.cls.get<string>(CORRELATION_ID_KEY),
      );
    }
    const client = this.remoteClients[service];
    return this.call((metadata, options) =>
      client.replayDeadLetter(request, metadata, options),
    );
  }

  async replayQueue(
    service: DeadLetterServiceName,
    request: ReplayDeadLetterQueueRequest,
  ): Promise<ReplayDeadLetterQueueResponse> {
    if (service === 'gateway') {
      if (!this.gatewayLocalAdmin) {
        throw grpcStatusException(14);
      }
      return this.gatewayLocalAdmin.replayQueue(
        request.queueName,
        request.actorAccountId,
        this.cls.get<string>(CORRELATION_ID_KEY),
      );
    }
    const client = this.remoteClients[service];
    return this.call((metadata, options) =>
      client.replayDeadLetterQueue(request, metadata, options),
    );
  }

  private async call<T>(
    invoke: (metadata: Metadata, options: { deadline: number }) => Observable<T>,
  ): Promise<T> {
    const metadata = createGrpcMetadataWithCaller(this.cls);
    const deadline = Date.now() + DLQ_CALL_TIMEOUT_MS;
    try {
      return await firstValueFrom(
        invoke(metadata, { deadline }).pipe(
          timeout(DLQ_CALL_TIMEOUT_MS + TIMEOUT_GRACE_MS),
        ),
      );
    } catch (error: unknown) {
      const refusal = refusalHttpExceptionFrom(error);
      if (refusal) throw refusal;
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'number') {
        this.logger.warn(`Dead-letter RPC failed with gRPC status ${code}`);
        throw grpcStatusException(code);
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw grpcStatusException(4);
      }
      throw error;
    }
  }
}
