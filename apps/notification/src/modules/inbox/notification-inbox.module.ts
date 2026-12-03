import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ACCOUNT_DETAILS_CHANGED_EVENT_TYPE,
  BOOKING_CONFIRMED_EVENT_TYPE,
  EMAIL_VERIFIED_EVENT_TYPE,
  EMAIL_VERIFIED_VERSION,
  REFUND_COMPLETED_EVENT_TYPE,
  TICKET_CANCELLED_EVENT_TYPE,
  TRAVELLER_NOTIFICATION_VERSION,
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_DELAYED_EVENT_TYPE,
  TRIP_REMINDER_DUE_EVENT_TYPE,
} from '@app/contracts';
import { MessagingModule } from '@app/messaging';
import {
  EVENT_SUBSCRIPTIONS,
  type EventSubscription,
} from '@app/messaging/consumer/event-subscription.js';
import { EventConsumerService } from '@app/messaging/consumer/event-consumer.service.js';
import { EventFailureRouter } from '@app/messaging/consumer/event-failure-router.js';
import { MessageRepublisher } from '@app/messaging/consumer/message-republisher.js';
import { PROCESSED_EVENT_STORE } from '@app/messaging/consumer/processed-event.port.js';
import { TypeOrmProcessedEventStore } from '@app/messaging/consumer/typeorm-processed-event.store.js';
import type { EventHandlerPort } from '@app/messaging/consumer/event-handler.port.js';
import { NotificationDeliveryModule } from '../delivery/notification-delivery.module.js';
import { AccountContactEntity } from './entities/account-contact.entity.js';
import { NotificationDeliveryEntity } from './entities/notification-delivery.entity.js';
import { NotificationDeviceEntity } from './entities/notification-device.entity.js';
import { NotificationEntity } from './entities/notification.entity.js';
import { AccountContactConsumer } from './account-contact.consumer.js';
import { NotificationEventConsumer } from './notification-event.consumer.js';
import { NotificationInboxRepository } from './notification-inbox.repository.js';
import { SimulatedPushProvider } from './simulated-push.provider.js';

const ACCOUNT_DETAILS_QUEUE = 'notification.account-details-changed';
const EMAIL_VERIFIED_QUEUE = 'notification.email-verified';
const BUSINESS_EVENT_QUEUE_PREFIX = 'notification.traveller';

export function createNotificationInboxSubscriptions(
  accountHandler: EventHandlerPort,
  notificationHandler: EventHandlerPort,
): EventSubscription[] {
  return [
    {
      eventType: EMAIL_VERIFIED_EVENT_TYPE,
      version: EMAIL_VERIFIED_VERSION,
      queueName: EMAIL_VERIFIED_QUEUE,
      handler: accountHandler,
    },
    {
      eventType: ACCOUNT_DETAILS_CHANGED_EVENT_TYPE,
      version: 1,
      queueName: ACCOUNT_DETAILS_QUEUE,
      handler: accountHandler,
    },
    ...[
      BOOKING_CONFIRMED_EVENT_TYPE,
      TICKET_CANCELLED_EVENT_TYPE,
      REFUND_COMPLETED_EVENT_TYPE,
      TRIP_DELAYED_EVENT_TYPE,
      TRIP_CANCELLED_EVENT_TYPE,
      TRIP_REMINDER_DUE_EVENT_TYPE,
    ].map((eventType) => ({
      eventType,
      version: TRAVELLER_NOTIFICATION_VERSION,
      queueName: `${BUSINESS_EVENT_QUEUE_PREFIX}.${eventType}`,
      handler: notificationHandler,
    })),
  ];
}

@Module({
  imports: [
    MessagingModule,
    NotificationDeliveryModule,
    TypeOrmModule.forFeature([
      AccountContactEntity,
      NotificationDeliveryEntity,
      NotificationDeviceEntity,
      NotificationEntity,
    ]),
  ],
  providers: [
    NotificationInboxRepository,
    AccountContactConsumer,
    NotificationEventConsumer,
    SimulatedPushProvider,
    TypeOrmProcessedEventStore,
    {
      provide: PROCESSED_EVENT_STORE,
      useExisting: TypeOrmProcessedEventStore,
    },
    {
      provide: EVENT_SUBSCRIPTIONS,
      useFactory: createNotificationInboxSubscriptions,
      inject: [AccountContactConsumer, NotificationEventConsumer],
    },
    MessageRepublisher,
    EventFailureRouter,
    EventConsumerService,
  ],
  exports: [NotificationInboxRepository],
})
export class NotificationInboxModule {}
