import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import {
  BOOKING_REFUNDED_EVENT_TYPE,
  BOOKING_REFUNDED_VERSION,
  BOOKING_SEATS_CHANGED_EVENT_TYPE,
  BOOKING_SEATS_CHANGED_VERSION,
  IDENTITY_PACKAGE_NAME,
  REFUND_COMPLETED_EVENT_TYPE,
  REFUND_COMPLETED_VERSION,
  TICKET_CANCELLED_EVENT_TYPE,
  TICKET_CANCELLED_VERSION,
  getIdentityProtoPath,
} from '@app/contracts';
import {
  EVENT_SUBSCRIPTIONS,
  type EventSubscription,
} from '@app/messaging/consumer/event-subscription.js';
import { EventConsumerService } from '@app/messaging/consumer/event-consumer.service.js';
import { EventFailureRouter } from '@app/messaging/consumer/event-failure-router.js';
import { MessageRepublisher } from '@app/messaging/consumer/message-republisher.js';
import { PROCESSED_EVENT_STORE } from '@app/messaging/consumer/processed-event.port.js';
import { TypeOrmProcessedEventStore } from '@app/messaging/consumer/typeorm-processed-event.store.js';
import { MessagingModule } from '@app/messaging';

import { ProfileCompletedModule } from '../profile-completed/profile-completed.module.js';
import { NotificationsStoreModule } from '../trip-notifications/notifications-store.module.js';
import { NodemailerEmailSender } from '../verification-emails/email-sender.js';
import { BookingRefundedConsumer } from './consumers/booking-refunded.consumer.js';
import { RefundCompletedConsumer } from './consumers/refund-completed.consumer.js';
import { SeatsChangedConsumer } from './consumers/seats-changed.consumer.js';
import { TicketCancelledConsumer } from './consumers/ticket-cancelled.consumer.js';
import {
  NOTIFICATION_IDENTITY_GRPC,
  NotificationRecipientService,
} from './notification-recipient.service.js';

export const SEATS_CHANGED_QUEUE = 'notification.booking.seats-changed';
export const BOOKING_REFUNDED_QUEUE = 'notification.booking.refunded';
export const TICKET_CANCELLED_QUEUE = 'notification.ticket.cancelled';
export const REFUND_COMPLETED_QUEUE = 'notification.payment.refund.completed';

export function createBookingOutcomeSubscriptions(
  seatsChanged: SeatsChangedConsumer,
  refunded: BookingRefundedConsumer,
  ticketCancelled: TicketCancelledConsumer,
  refundCompleted: RefundCompletedConsumer,
): EventSubscription[] {
  return [
    {
      eventType: BOOKING_SEATS_CHANGED_EVENT_TYPE,
      version: BOOKING_SEATS_CHANGED_VERSION,
      queueName: SEATS_CHANGED_QUEUE,
      handler: seatsChanged,
      retryIndefinitely: true,
    },
    {
      eventType: BOOKING_REFUNDED_EVENT_TYPE,
      version: BOOKING_REFUNDED_VERSION,
      queueName: BOOKING_REFUNDED_QUEUE,
      handler: refunded,
      retryIndefinitely: true,
    },
    {
      eventType: TICKET_CANCELLED_EVENT_TYPE,
      version: TICKET_CANCELLED_VERSION,
      queueName: TICKET_CANCELLED_QUEUE,
      handler: ticketCancelled,
      retryIndefinitely: true,
    },
    {
      eventType: REFUND_COMPLETED_EVENT_TYPE,
      version: REFUND_COMPLETED_VERSION,
      queueName: REFUND_COMPLETED_QUEUE,
      handler: refundCompleted,
      retryIndefinitely: true,
    },
  ];
}

/**
 * Two of TA-107's three events reach notification here (`booking.confirmed`'s
 * email is TA-108's, since it carries the tickets and the QR). Reuses
 * `NodemailerEmailSender` and the traveller directory `profile-completed`
 * already built; adds no new email-delivery log since this isn't a
 * verification code.
 */
@Module({
  imports: [
    MessagingModule,
    ProfileCompletedModule,
    NotificationsStoreModule,
    ClientsModule.registerAsync([
      {
        name: NOTIFICATION_IDENTITY_GRPC,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: IDENTITY_PACKAGE_NAME,
            protoPath: getIdentityProtoPath(),
            url: process.env.IDENTITY_GRPC_URL?.trim() || 'identity:50051',
          },
        }),
      },
    ]),
  ],
  providers: [
    SeatsChangedConsumer,
    BookingRefundedConsumer,
    TicketCancelledConsumer,
    RefundCompletedConsumer,
    NotificationRecipientService,
    NodemailerEmailSender,
    TypeOrmProcessedEventStore,
    {
      provide: PROCESSED_EVENT_STORE,
      useExisting: TypeOrmProcessedEventStore,
    },
    {
      provide: EVENT_SUBSCRIPTIONS,
      useFactory: createBookingOutcomeSubscriptions,
      inject: [
        SeatsChangedConsumer,
        BookingRefundedConsumer,
        TicketCancelledConsumer,
        RefundCompletedConsumer,
      ],
    },
    MessageRepublisher,
    EventFailureRouter,
    EventConsumerService,
  ],
  // TA-108's confirmation email finds its recipient the same way.
  exports: [NotificationRecipientService],
})
export class BookingOutcomesModule {}
