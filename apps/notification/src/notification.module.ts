import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  CommonModule,
  MigrationModule,
  createTypeOrmAsyncOptions,
} from '@app/common';
import { DeadLetterAdminModule, MessagingModule } from '@app/messaging';
import { migrations } from './database/migrations/index.js';
import { VerificationEmailsModule } from './modules/verification-emails/verification-emails.module.js';
import { ProfileCompletedModule } from './modules/profile-completed/profile-completed.module.js';
import { BookingOutcomesModule } from './modules/booking-outcomes/booking-outcomes.module.js';
import { BookingConfirmationModule } from './modules/booking-confirmation/booking-confirmation.module.js';
import { TripNotificationsModule } from './modules/trip-notifications/trip-notifications.module.js';
import { ServiceInfoController } from './service-info.controller.js';

/** Wires shared services and features; connections open only during startup. */
@Module({
  imports: [
    TypeOrmModule.forRootAsync(
      createTypeOrmAsyncOptions(undefined, { migrations }),
    ),
    CommonModule,
    MessagingModule,
    DeadLetterAdminModule.forService('notification'),
    MigrationModule,
    VerificationEmailsModule,
    ProfileCompletedModule,
    BookingOutcomesModule,
    BookingConfirmationModule,
    TripNotificationsModule,
  ],
  controllers: [ServiceInfoController],
})
export class NotificationModule {}
