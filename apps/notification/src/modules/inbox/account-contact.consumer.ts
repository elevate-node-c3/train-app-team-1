import { Injectable } from '@nestjs/common';
import {
  ACCOUNT_DETAILS_CHANGED_EVENT_TYPE,
  EMAIL_VERIFIED_EVENT_TYPE,
  type EventEnvelope,
} from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';
import { InvalidEventPayloadError } from '@app/messaging/event-errors.js';
import { NotificationInboxRepository } from './notification-inbox.repository.js';

@Injectable()
export class AccountContactConsumer implements EventHandlerPort {
  constructor(private readonly inbox: NotificationInboxRepository) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    const payload = asRecord(envelope.payload);
    const accountId = requiredString(payload, 'accountId');
    const email = requiredEmail(payload);

    if (envelope.type === EMAIL_VERIFIED_EVENT_TYPE) {
      await this.inbox.updateAccountEmail(accountId, email);
    } else if (envelope.type === ACCOUNT_DETAILS_CHANGED_EVENT_TYPE) {
      const language = payload.language === 'en' ? 'en' : 'ar';
      await this.inbox.upsertAccount(accountId, email, language);
    } else {
      throw new InvalidEventPayloadError('Unsupported account update event');
    }

    return { status: 'handled' };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidEventPayloadError('Account update payload must be an object');
  }
  return value as Record<string, unknown>;
}

function requiredString(
  payload: Record<string, unknown>,
  key: string,
): string {
  const value = payload[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidEventPayloadError(
      `Account update payload requires '${key}'`,
    );
  }
  return value;
}

function requiredEmail(payload: Record<string, unknown>): string {
  const email = requiredString(payload, 'email');
  if (!email.includes('@')) {
    throw new InvalidEventPayloadError(
      "Account update payload field 'email' must be an email address",
    );
  }
  return email;
}
