import { Injectable, Logger } from '@nestjs/common';
import type { EventEnvelope, TravellerNotificationPayloadV1 } from '@app/contracts';
import type {
  EventHandlerPort,
  EventHandlingResult,
} from '@app/messaging/consumer/event-handler.port.js';
import { NodemailerEmailSender } from '../verification-emails/email-sender.js';
import { NotificationInboxRepository } from './notification-inbox.repository.js';
import {
  copySafeNotificationParameters,
  messageCodeForEvent,
  renderNotificationMessage,
} from './message-catalog.js';
import {
  PushTokenRejectedError,
  SimulatedPushProvider,
} from './simulated-push.provider.js';

@Injectable()
export class NotificationEventConsumer implements EventHandlerPort {
  private readonly logger = new Logger(NotificationEventConsumer.name);

  constructor(
    private readonly inbox: NotificationInboxRepository,
    private readonly email: NodemailerEmailSender,
    private readonly push: SimulatedPushProvider,
  ) {}

  async handle(envelope: EventEnvelope): Promise<EventHandlingResult> {
    const messageCode = messageCodeForEvent(envelope.type);
    if (!messageCode) {
      throw new Error(`Unsupported notification event '${envelope.type}'`);
    }
    const payload = asRecord(envelope.payload);
    const parameters = copySafeNotificationParameters(payload);
    if (!parameters.bookingReference && !parameters.ticketId) {
      throw new Error('Notification event must point to a booking or ticket');
    }
    const languageAtDelivery = await this.inbox.getAccount(parameters.accountId);

    await this.inbox.createInboxEntry({
      eventId: envelope.id,
      accountId: parameters.accountId,
      messageCode,
      parameters,
      occurredAt: new Date(envelope.occurredAt),
    });

    const copy = renderNotificationMessage(
      messageCode,
      parameters,
      languageAtDelivery.language,
    );
    const failures: Error[] = [];

    try {
      await this.deliverEmail(
        envelope,
        parameters,
        languageAtDelivery.email,
        languageAtDelivery.language,
        copy,
      );
    } catch (error: unknown) {
      failures.push(asError(error));
    }

    const devices = await this.inbox.listDevices(parameters.accountId);
    for (const device of devices) {
      try {
        await this.deliverPush(envelope, parameters, device, copy);
      } catch (error: unknown) {
        failures.push(asError(error));
      }
    }

    if (failures.length > 0) {
      this.logger.warn(
        `One or more notification channels need retry for event ${envelope.id}`,
      );
      throw new Error('Notification channel delivery needs retry');
    }
    return { status: 'handled' };
  }

  private async deliverEmail(
    envelope: EventEnvelope,
    parameters: TravellerNotificationPayloadV1,
    email: string,
    language: 'ar' | 'en',
    copy: { title: string; body: string },
  ): Promise<void> {
    const delivery = {
      eventId: envelope.id,
      accountId: parameters.accountId,
      channel: 'email' as const,
      deviceId: null,
    };
    const attempt = await this.inbox.beginDelivery(delivery);
    if (attempt === null) {
      if (await this.inbox.isDeliveryTerminal(delivery)) return;
      throw new Error('Email delivery is already in progress');
    }

    try {
      const details = emailDetails(parameters, language);
      await this.email.send({
        to: email,
        subject: copy.title,
        text: [copy.body, '', details].filter(Boolean).join('\n'),
        html: `<div dir="${language === 'ar' ? 'rtl' : 'ltr'}"><p>${escapeHtml(copy.body)}</p><p>${escapeHtml(details)}</p></div>`,
      });
      await this.inbox.completeDelivery({ ...delivery, status: 'sent' });
    } catch (error: unknown) {
      const retrying = attempt < this.inbox.maxDeliveryAttempts;
      await this.inbox.completeDelivery({
        ...delivery,
        status: retrying ? 'pending' : 'failed',
        error: errorName(error),
      });
      if (retrying) throw error;
      this.logger.error(
        `Email delivery permanently failed for event ${envelope.id}`,
      );
    }
  }

  private async deliverPush(
    envelope: EventEnvelope,
    parameters: TravellerNotificationPayloadV1,
    device: { accountId: string; deviceId: string; pushToken: string },
    copy: { title: string; body: string },
  ): Promise<void> {
    const delivery = {
      eventId: envelope.id,
      accountId: parameters.accountId,
      channel: 'push' as const,
      deviceId: device.deviceId,
    };
    const attempt = await this.inbox.beginDelivery(delivery);
    if (attempt === null) {
      if (await this.inbox.isDeliveryTerminal(delivery)) return;
      throw new Error('Push delivery is already in progress');
    }

    try {
      await this.push.send({
        accountId: parameters.accountId,
        deviceId: device.deviceId,
        token: device.pushToken,
        title: copy.title,
        body: copy.body,
      });
      await this.inbox.completeDelivery({ ...delivery, status: 'sent' });
    } catch (error: unknown) {
      if (error instanceof PushTokenRejectedError) {
        await this.inbox.rejectDevice(parameters.accountId, device.deviceId);
        await this.inbox.completeDelivery({
          ...delivery,
          status: 'failed',
          error: 'token_rejected',
        });
        return;
      }
      const retrying = attempt < this.inbox.maxDeliveryAttempts;
      await this.inbox.completeDelivery({
        ...delivery,
        status: retrying ? 'pending' : 'failed',
        error: errorName(error),
      });
      if (retrying) throw error;
      this.logger.error(
        `Push delivery permanently failed for event ${envelope.id}, device ${device.deviceId}`,
      );
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Notification event payload must be an object');
  }
  return value as Record<string, unknown>;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Unknown delivery error');
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

function emailDetails(
  parameters: TravellerNotificationPayloadV1,
  language: 'ar' | 'en',
): string {
  const lines: string[] = [];
  if (parameters.bookingReference) {
    lines.push(
      language === 'ar'
        ? `مرجع الحجز: ${parameters.bookingReference}`
        : `Booking reference: ${parameters.bookingReference}`,
    );
  }
  if (parameters.ticketId) {
    lines.push(
      language === 'ar'
        ? `رقم التذكرة: ${parameters.ticketId}`
        : `Ticket: ${parameters.ticketId}`,
    );
  }
  const origin = parameters.originStation?.[language === 'ar' ? 'nameAr' : 'nameEn'];
  const destination =
    parameters.destinationStation?.[language === 'ar' ? 'nameAr' : 'nameEn'];
  if (origin && destination) {
    lines.push(
      language === 'ar'
        ? `من ${origin} إلى ${destination}`
        : `From ${origin} to ${destination}`,
    );
  }
  return lines.join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
