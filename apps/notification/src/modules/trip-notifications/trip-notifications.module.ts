import { Module } from '@nestjs/common';
import {
  EVENT_SUBSCRIPTIONS,
  EventConsumerService,
  EventFailureRouter,
  MessageRepublisher,
  MessagingModule,
  OutboxModule,
  PROCESSED_EVENT_STORE,
  TypeOrmProcessedEventStore,
} from '@app/messaging';

import { BookingOutcomesModule } from '../booking-outcomes/booking-outcomes.module.js';
import { NodemailerEmailSender } from '../verification-emails/email-sender.js';
import { NotificationsStoreModule } from './notifications-store.module.js';
import { NotificationsGrpcController } from './notifications.grpc.controller.js';
import { ReminderDispatchWorker } from './reminder-dispatch.worker.js';
import { ReminderDispatchService } from './services/reminder-dispatch.service.js';
import { TripDisruptionNotificationsService } from './services/trip-disruption-notifications.service.js';
import {
  TripDisruptionNotificationsConsumer,
  createTripDisruptionNotificationSubscriptions,
} from './trip-disruption-notifications.consumer.js';

@Module({
  imports: [
    MessagingModule,
    OutboxModule,
    BookingOutcomesModule,
    NotificationsStoreModule,
  ],
  controllers: [NotificationsGrpcController],
  providers: [
    NodemailerEmailSender,
    TripDisruptionNotificationsService,
    ReminderDispatchService,
    ReminderDispatchWorker,
    TripDisruptionNotificationsConsumer,
    TypeOrmProcessedEventStore,
    { provide: PROCESSED_EVENT_STORE, useExisting: TypeOrmProcessedEventStore },
    {
      provide: EVENT_SUBSCRIPTIONS,
      useFactory: createTripDisruptionNotificationSubscriptions,
      inject: [TripDisruptionNotificationsConsumer],
    },
    MessageRepublisher,
    EventFailureRouter,
    EventConsumerService,
  ],
})
export class TripNotificationsModule {}
