import { Injectable, Logger } from '@nestjs/common';

export class PushTokenRejectedError extends Error {
  constructor() {
    super('Push provider rejected the token');
    this.name = 'PushTokenRejectedError';
  }
}

export interface PushMessage {
  accountId: string;
  deviceId: string;
  token: string;
  title: string;
  body: string;
}

export interface PushProvider {
  send(message: PushMessage): Promise<void>;
}

@Injectable()
export class SimulatedPushProvider implements PushProvider {
  private readonly logger = new Logger(SimulatedPushProvider.name);

  async send(message: PushMessage): Promise<void> {
    if (
      process.env.SIMULATED_PUSH_REJECT_ALL === 'true' ||
      message.token.startsWith('reject:')
    ) {
      throw new PushTokenRejectedError();
    }
    if (process.env.SIMULATED_PUSH_FAILURES === 'true') {
      throw new Error('Simulated push provider is unavailable');
    }
    this.logger.log(
      `Simulated push accepted for account ${message.accountId}, device ${message.deviceId}`,
    );
  }
}
