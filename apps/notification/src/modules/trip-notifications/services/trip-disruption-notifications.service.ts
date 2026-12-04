import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OUTBOX, type OutboxPort } from '@app/messaging';
import { maskEmail } from '@app/common/logging/pii-redactor.js';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';
import type { UnitOfWorkPort } from '@app/common/persistence/unit-of-work.port.js';
import {
  ErrorCode,
  type BookingAffectedByDelayPayloadV1,
  type ListNotificationsRequest,
  type ListNotificationsResponse,
  type MarkNotificationReadRequest,
  type MarkNotificationReadResponse,
  type TripCancellationBookingVoidedPayloadV1,
  type TripCancelledPayloadV1,
  type TripDelayedPayloadV1,
  type UnreadCountResponse,
} from '@app/contracts';

import { NotificationRecipientService } from '../../booking-outcomes/notification-recipient.service.js';
import { NodemailerEmailSender } from '../../verification-emails/email-sender.js';
import { NotificationInboxRepository } from '../notification-inbox.repository.js';
import {
  renderTripCancellationBookingCopy,
  renderTripDelayBookingCopy,
} from '../trip-disruption.template.js';
import { buildTripCancellationNotified } from '../trip-notifications-events.factory.js';
import { PushSimulatorService } from '../push-simulator.js';
import { UnreadCountService } from './unread-count.service.js';

export class NotificationDomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'NotificationDomainError';
  }
}

@Injectable()
export class TripDisruptionNotificationsService {
  private readonly logger = new Logger(TripDisruptionNotificationsService.name);

  constructor(
    private readonly repository: NotificationInboxRepository,
    private readonly recipients: NotificationRecipientService,
    private readonly emails: NodemailerEmailSender,
    private readonly push: PushSimulatorService,
    @Inject(UNIT_OF_WORK) private readonly unitOfWork: UnitOfWorkPort,
    @Inject(OUTBOX) private readonly outbox: OutboxPort,
    private readonly unread: UnreadCountService,
  ) {}

  async handleBookingVoided(
    payload: TripCancellationBookingVoidedPayloadV1,
    correlationId: string,
  ): Promise<void> {
    const dedupKey = `trip_cancel:${payload.cancellationId}:${payload.bookingReference}`;
    if (await this.repository.hasInboxDedupKey(dedupKey)) {
      return;
    }

    await this.unitOfWork.withTransaction(async (ctx) => {
      await this.repository.cancelRemindersForBooking(
        ctx,
        payload.bookingReference,
        payload.tripId,
      );
    });

    const recipient = await this.recipients.recipientFor(payload.accountId);
    const copy = renderTripCancellationBookingCopy(payload, recipient.language);

    await this.emails.send({
      to: recipient.email,
      subject: copy.email.subject,
      text: copy.email.text,
      html: copy.email.html,
    });

    await this.unitOfWork.withTransaction(async (ctx) => {
      const inserted = await this.repository.recordInboxEntry(ctx, {
        accountId: payload.accountId,
        dedupKey,
        kind: 'TRIP_CANCELLED',
        titleEn: copy.titleEn,
        titleAr: copy.titleAr,
        bodyEn: copy.bodyEn,
        bodyAr: copy.bodyAr,
        metadata: {
          cancellationId: payload.cancellationId,
          tripId: payload.tripId,
          bookingReference: payload.bookingReference,
          bookingCode: payload.bookingCode,
          totalRefundPiastres: payload.totalRefundPiastres,
          isRoundTrip: payload.isRoundTrip,
          otherLegValid: payload.otherLegValid,
          tickets: payload.tickets.map((t) => ({
            ticketId: t.ticketId,
            ticketNumber: t.ticketNumber,
            refundPiastres: t.refundPiastres,
          })),
        },
      });

      await this.push.sendInTx(ctx, {
        accountId: payload.accountId,
        dedupKey,
        kind: 'TRIP_CANCELLED',
        language: recipient.language,
        title: copy.pushTitle,
        body: copy.pushBody,
        data: {
          cancellationId: payload.cancellationId,
          tripId: payload.tripId,
          bookingReference: payload.bookingReference,
        },
      });

      if (inserted) {
        await this.outbox.append(
          ctx,
          buildTripCancellationNotified({
            eventId: randomUUID(),
            correlationId,
            occurredAt: new Date(),
            payload: {
              cancellationId: payload.cancellationId,
              tripId: payload.tripId,
              bookingReference: payload.bookingReference,
              notifiedAt: new Date().toISOString(),
            },
          }),
        );
      }
    });

    // After the commit: invalidating inside it would cache the pre-write count.
    await this.unread.invalidate(payload.accountId);

    this.logger.log(
      `Trip cancellation notification sent to ${maskEmail(recipient.email)} for booking ${payload.bookingReference}`,
    );
  }

  async handleBookingAffectedByDelay(
    payload: BookingAffectedByDelayPayloadV1,
  ): Promise<void> {
    const dedupKey = `trip_delay:${payload.tripId}:${payload.delaySequence}:${payload.bookingReference}`;
    if (await this.repository.hasInboxDedupKey(dedupKey)) {
      return;
    }

    const recipient = await this.recipients.recipientFor(payload.accountId);
    const copy = renderTripDelayBookingCopy(payload, recipient.language);

    await this.emails.send({
      to: recipient.email,
      subject: copy.email.subject,
      text: copy.email.text,
      html: copy.email.html,
    });

    await this.unitOfWork.withTransaction(async (ctx) => {
      await this.repository.recordInboxEntry(ctx, {
        accountId: payload.accountId,
        dedupKey,
        kind: 'TRIP_DELAYED',
        titleEn: copy.titleEn,
        titleAr: copy.titleAr,
        bodyEn: copy.bodyEn,
        bodyAr: copy.bodyAr,
        metadata: {
          tripId: payload.tripId,
          delaySequence: payload.delaySequence,
          bookingReference: payload.bookingReference,
          bookingCode: payload.bookingCode,
          deltaMinutes: payload.deltaMinutes,
          freeCancellationOpen: payload.tickets.some(
            (t) => t.freeCancellationOpen,
          ),
          tickets: payload.tickets,
        },
      });

      await this.push.sendInTx(ctx, {
        accountId: payload.accountId,
        dedupKey,
        kind: 'TRIP_DELAYED',
        language: recipient.language,
        title: copy.pushTitle,
        body: copy.pushBody,
        data: {
          tripId: payload.tripId,
          delaySequence: payload.delaySequence,
          bookingReference: payload.bookingReference,
          freeCancellationOpen: payload.tickets.some(
            (t) => t.freeCancellationOpen,
          ),
        },
      });
    });

    await this.unread.invalidate(payload.accountId);

    this.logger.log(
      `Trip delay notification sent to ${maskEmail(recipient.email)} for booking ${payload.bookingReference} (seq ${payload.delaySequence})`,
    );
  }

  async handleTripDelayed(payload: TripDelayedPayloadV1): Promise<void> {
    await this.unitOfWork.withTransaction(async (ctx) => {
      await this.repository.rescheduleRemindersForDelay(ctx, payload);
    });
  }

  async listInbox(
    accountId: string,
    request: ListNotificationsRequest,
  ): Promise<ListNotificationsResponse> {
    if (!accountId) throw new NotificationDomainError(ErrorCode.UNAUTHORIZED);
    const page = await this.repository.listInbox({
      accountId,
      limit: request.limit,
      cursor: request.cursor,
      language: request.language,
    });
    return { ...page, unreadCount: await this.unread.current(accountId) };
  }

  async getUnreadCount(accountId: string): Promise<UnreadCountResponse> {
    if (!accountId) throw new NotificationDomainError(ErrorCode.UNAUTHORIZED);
    return { unreadCount: await this.unread.current(accountId) };
  }

  async markRead(
    accountId: string,
    request: MarkNotificationReadRequest,
  ): Promise<MarkNotificationReadResponse> {
    if (!accountId) throw new NotificationDomainError(ErrorCode.UNAUTHORIZED);
    const updated = await this.repository.markRead(
      accountId,
      request.notificationId,
    );
    if (!updated) {
      throw new NotificationDomainError(ErrorCode.RESOURCE_NOT_FOUND);
    }
    await this.unread.invalidate(accountId);
    return { ...updated, unreadCount: await this.unread.current(accountId) };
  }

  /**
   * Marks everything that existed when the request arrived, so a notification
   * landing in the same instant stays unread and the count comes back as 1
   * rather than 0.
   */
  async markAllRead(accountId: string): Promise<UnreadCountResponse> {
    if (!accountId) throw new NotificationDomainError(ErrorCode.UNAUTHORIZED);
    const asOf = new Date();
    const marked = await this.repository.markAllRead(accountId, asOf);
    if (marked > 0) {
      await this.unread.invalidate(accountId);
    }
    return { unreadCount: await this.unread.current(accountId) };
  }

  async handleTripCancelled(payload: TripCancelledPayloadV1): Promise<void> {
    await this.repository.markTripCancelled(
      payload.tripId,
      payload.cancellationId,
      payload.cancelledAt,
    );
  }
}
