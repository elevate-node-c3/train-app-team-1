import { Injectable, Logger } from '@nestjs/common';
import { ErrorCode } from '@app/contracts';

import { NotificationInboxRepository } from '../notification-inbox.repository.js';
import { maskToken } from '../push-simulator.js';
import { NotificationDomainError } from './trip-disruption-notifications.service.js';

const MAX_TOKEN_LENGTH = 512;

@Injectable()
export class DevicePushTokenService {
  private readonly logger = new Logger(DevicePushTokenService.name);

  constructor(private readonly repository: NotificationInboxRepository) {}

  /** Safe to repeat, and it moves a token that belonged to another account. */
  async register(accountId: string, token: string): Promise<void> {
    const clean = this.require(accountId, token);
    await this.repository.registerPushToken(clean, accountId);
    this.logger.log(`Registered push token ${maskToken(clean)}`);
  }

  /** Signing out: this device stops receiving this account's pushes. */
  async unregister(accountId: string, token: string): Promise<void> {
    const clean = this.require(accountId, token);
    await this.repository.removePushToken(clean, accountId);
    this.logger.log(`Removed push token ${maskToken(clean)}`);
  }

  /** An empty token would match every device, so it is never accepted. */
  private require(accountId: string, token: string): string {
    if (!accountId) throw new NotificationDomainError(ErrorCode.UNAUTHORIZED);
    const clean = token?.trim();
    if (!clean || clean.length > MAX_TOKEN_LENGTH) {
      throw new NotificationDomainError(ErrorCode.VALIDATION_ERROR);
    }
    return clean;
  }
}
