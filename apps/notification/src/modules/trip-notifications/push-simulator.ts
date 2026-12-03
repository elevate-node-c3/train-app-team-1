import { Injectable, Logger } from '@nestjs/common';
import type { SupportedLanguage } from '@app/contracts';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';

import { pushSimulatorMode } from '../../config/push-settings.js';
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
 *
 * TA-113 gives it the account's registered devices. A token the provider
 * rejects is deleted rather than retried forever, and no provider failure ever
 * propagates: this runs inside the caller's transaction, so throwing would roll
 * back the inbox entry the traveller is entitled to keep.
 *
 * A lock screen is public, so the title and body here are the inbox copy: no
 * National ID, phone number, QR payload or share link.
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
    if (!inserted) {
      // A redelivered event: this push already went out.
      return false;
    }

    await this.deliverToDevices(ctx, message);
    return true;
  }

  private async deliverToDevices(
    ctx: TransactionContext,
    message: SimulatedPushMessage,
  ): Promise<void> {
    const mode = pushSimulatorMode();
    const tokens = await this.repository.pushTokensFor(message.accountId, ctx);

    if (tokens.length === 0) {
      this.logger.log(
        `[PUSH SIMULATOR] Recorded ${message.kind} (${message.language}) for account ${message.accountId} with no registered device`,
      );
      return;
    }

    for (const token of tokens) {
      if (mode === 'reject') {
        await this.repository.removeRejectedPushToken(token, ctx);
        this.logger.log(
          `[PUSH SIMULATOR] Removed token ${maskToken(token)} rejected by the provider`,
        );
        continue;
      }
      if (mode === 'fail') {
        this.logger.warn(
          `[PUSH SIMULATOR] Provider unavailable for token ${maskToken(token)}; ${message.kind} stays recorded`,
        );
        continue;
      }
      this.logger.log(
        `[PUSH SIMULATOR] Delivered ${message.kind} (${message.language}) to ${maskToken(token)}: "${message.title}"`,
      );
    }
  }
}

/** A token identifies a device; the log keeps only enough to trace it. */
export function maskToken(token: string): string {
  return token.length <= 6
    ? '***'
    : `${token.slice(0, 3)}***${token.slice(-3)}`;
}
