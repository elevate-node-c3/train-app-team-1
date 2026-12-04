import { Injectable } from '@nestjs/common';
import type {
  DeadLetterEntry,
  ListDeadLettersResponse,
  ReplayDeadLetterQueueResponse,
  ReplayDeadLetterResponse,
} from '@app/contracts';

import { DeadLetterOperationsGrpcClientService } from '../dead-letter-operations.grpc.client.js';
import {
  ALL_DEAD_LETTER_SERVICES,
  type DeadLetterServiceName,
} from '../types/reconciliation-operations.types.js';

@Injectable()
export class DeadLetterOperationsService {
  constructor(
    private readonly client: DeadLetterOperationsGrpcClientService,
  ) {}

  async listDeadLetters(query: {
    service?: DeadLetterServiceName;
    queueName?: string;
    status?: 'dead_lettered' | 'replayed' | 'all';
    limit?: number;
  }): Promise<ListDeadLettersResponse> {
    const limit = query.limit ?? 100;
    const req = {
      queueName: query.queueName ?? '',
      status: query.status ?? 'dead_lettered',
      limit,
    };

    if (query.service) {
      return this.client.listDeadLetters(query.service, req);
    }

    const pages = await Promise.all(
      ALL_DEAD_LETTER_SERVICES.map((service) =>
        this.client.listDeadLetters(service, req),
      ),
    );

    const merged: DeadLetterEntry[] = pages
      .flatMap((page) => page.items ?? [])
      .sort((a, b) => b.lastFailedAt.localeCompare(a.lastFailedAt))
      .slice(0, limit);

    return { items: merged };
  }

  replayOne(
    service: DeadLetterServiceName,
    id: string,
    actorAccountId: string,
  ): Promise<ReplayDeadLetterResponse> {
    return this.client.replayOne(service, { id, actorAccountId });
  }

  replayQueue(
    service: DeadLetterServiceName,
    queueName: string,
    actorAccountId: string,
  ): Promise<ReplayDeadLetterQueueResponse> {
    return this.client.replayQueue(service, { queueName, actorAccountId });
  }
}
