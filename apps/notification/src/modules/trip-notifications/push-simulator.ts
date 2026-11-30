import { Injectable, Logger } from '@nestjs/common';
import type { SupportedLanguage } from '@app/contracts';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';

import { NotificationInboxRepository } from './notification-inbox.repository.js';

export interface SimulatedPushMessage {
  accountId: string;
  dedupKey: string;
  kind: string;
  language: SupportedLanguage;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

/**
 * Push notification simulator: durably records the rendered push payload for
 * inspection and logs delivery without relying on external APNs/FCM keys.
 */
@Injectable()
export class PushSimulatorService {
  private readonly logger = new Logger(PushSimulatorService.name);

  constructor(private readonly repository: NotificationInboxRepository) {}

  async sendInTx(
    ctx: TransactionContext,
    message: SimulatedPushMessage,
  ): Promise<boolean> {
    const inserted = await this.repository.recordPushDelivery(ctx, message);
    if (inserted) {
      this.logger.log(
        `[PUSH SIMULATOR] Delivered ${message.kind} (${message.language}) to account ${message.accountId}: "${message.title}"`,
      );
    }
    return inserted;
  }
}
