import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import { UNIT_OF_WORK } from '@app/common/persistence/unit-of-work.port.js';

import { DeliveryFailureEntity } from './entities/delivery-failure.entity.js';
import { DevicePushTokenEntity } from './entities/device-push-token.entity.js';
import { NotificationInboxEntity } from './entities/notification-inbox.entity.js';
import { PushDeliveryEntity } from './entities/push-delivery.entity.js';
import { TripReminderEntity } from './entities/trip-reminder.entity.js';
import { NotificationInboxRepository } from './notification-inbox.repository.js';
import { PushSimulatorService } from './push-simulator.js';
import { BookingOutcomeNotificationsService } from './services/booking-outcome-notifications.service.js';
import { DevicePushTokenService } from './services/device-push-token.service.js';
import { UnreadCountService } from './services/unread-count.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      NotificationInboxEntity,
      PushDeliveryEntity,
      TripReminderEntity,
      DevicePushTokenEntity,
      DeliveryFailureEntity,
    ]),
  ],
  providers: [
    NotificationInboxRepository,
    PushSimulatorService,
    UnreadCountService,
    DevicePushTokenService,
    BookingOutcomeNotificationsService,
    TypeOrmUnitOfWork,
    { provide: UNIT_OF_WORK, useExisting: TypeOrmUnitOfWork },
  ],
  exports: [
    NotificationInboxRepository,
    PushSimulatorService,
    UnreadCountService,
    DevicePushTokenService,
    BookingOutcomeNotificationsService,
    UNIT_OF_WORK,
    TypeOrmUnitOfWork,
  ],
})
export class NotificationsStoreModule {}
