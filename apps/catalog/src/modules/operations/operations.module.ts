import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  BOOKING_PACKAGE_NAME,
  getBookingProtoPath,
  getInventoryProtoPath,
  INVENTORY_PACKAGE_NAME,
  TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
  TRIP_CANCELLATION_FINISHED_VERSION,
  TRIP_DELAY_COUNTED_EVENT_TYPE,
  TRIP_DELAY_COUNTED_VERSION,
} from '@app/contracts';
import { MessagingModule } from '@app/messaging';
import { EventConsumerService } from '@app/messaging/consumer/event-consumer.service.js';
import { EventFailureRouter } from '@app/messaging/consumer/event-failure-router.js';
import { EVENT_SUBSCRIPTIONS } from '@app/messaging/consumer/event-subscription.js';
import { MessageRepublisher } from '@app/messaging/consumer/message-republisher.js';
import { PROCESSED_EVENT_STORE } from '@app/messaging/consumer/processed-event.port.js';
import { TypeOrmProcessedEventStore } from '@app/messaging/consumer/typeorm-processed-event.store.js';
// Import directly to avoid a consumer-side barrel cycle and undefined injection.
import { OutboxModule } from '@app/messaging/outbox/outbox.module.js';

import {
  bookingGrpcUrl,
  inventoryGrpcUrl,
} from '../../config/operations-settings.js';
import { CatalogCacheModule } from '../cache/catalog-cache.module.js';
import { CatalogCacheInvalidationPendingEntity } from '../invalidation/entities/catalog-cache-invalidation-pending.entity.js';
import { FareEntity } from '../fares/entities/fare.entity.js';
import { StationEntity } from '../stations/entities/station.entity.js';
import { TimetableEntity } from '../timetables/entities/timetable.entity.js';
import { TimetableStopEntity } from '../timetables/entities/timetable-stop.entity.js';
import { CoachLayoutEntity } from '../trains/entities/coach-layout.entity.js';
import { TrainEntity } from '../trains/entities/train.entity.js';
import { TrainCoachEntity } from '../trains/entities/train-coach.entity.js';
import { TravelClassEntity } from '../trains/entities/travel-class.entity.js';
import { DatedTripEntity } from '../trips/entities/dated-trip.entity.js';
import { TripStopEntity } from '../trips/entities/trip-stop.entity.js';
import { TripsModule } from '../trips/trips.module.js';
import { OperationsAuditEntity } from './entities/operations-audit.entity.js';
import { OperationsAuditOutcomeEntity } from './entities/operations-audit-outcome.entity.js';
import { OperationsRequestEntity } from './entities/operations-request.entity.js';
import {
  BOOKING_GRPC_CLIENT,
  BookingCancellationClient,
} from './booking-cancellation.grpc.client.js';
import {
  INVENTORY_GRPC_CLIENT,
  InventorySeatUsageClient,
} from './inventory-seat-usage.grpc.client.js';
import { FareChangeRepository } from './repositories/fare-change.repository.js';
import { FareChangeService } from './services/fare-change.service.js';
import { OperationsAuditRepository } from './repositories/operations-audit.repository.js';
import { OperationsAuditService } from './services/operations-audit.service.js';
import { OperationsGrpcController } from './operations.grpc.controller.js';
import { OperationsRequestRepository } from './repositories/operations-request.repository.js';
import { TimetablePublishRepository } from './repositories/timetable-publish.repository.js';
import { TimetablePublishService } from './services/timetable-publish.service.js';
import { TimetableVersionService } from './services/timetable-version.service.js';
import { TripDisruptionRepository } from './repositories/trip-disruption.repository.js';
import { TripDisruptionService } from './services/trip-disruption.service.js';
import {
  CATALOG_TRIP_CANCELLATION_FINISHED_QUEUE,
  CATALOG_TRIP_DELAY_COUNTED_QUEUE,
  TripDisruptionOutcomeConsumer,
} from './trip-disruption-outcome.consumer.js';

/**
 * Match inventory's server loader, including repeated-field shapes.
 * Keep defaults: true: proto3 omits zero soldCount/heldCount scalars, which must
 * decode as zero rather than unanswered counts. Catalog and gateway intentionally
 * omit defaults for their different schemas; do not unify these options.
 */
export const INVENTORY_GRPC_LOADER_OPTIONS = {
  enums: String,
  arrays: true,
  defaults: true,
} as const;

/**
 * Register every provider's entities locally: forFeature registrations do not
 * cross module boundaries, and omissions fail at runtime.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      TimetableEntity,
      TimetableStopEntity,
      TrainEntity,
      TrainCoachEntity,
      TravelClassEntity,
      CoachLayoutEntity,
      StationEntity,
      FareEntity,
      DatedTripEntity,
      TripStopEntity,
      OperationsAuditEntity,
      OperationsAuditOutcomeEntity,
      OperationsRequestEntity,
      CatalogCacheInvalidationPendingEntity,
    ]),
    MessagingModule,
    CatalogCacheModule,
    TripsModule,
    OutboxModule,
    ClientsModule.registerAsync([
      {
        name: INVENTORY_GRPC_CLIENT,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: INVENTORY_PACKAGE_NAME,
            protoPath: getInventoryProtoPath(),
            url: inventoryGrpcUrl(),
            loader: INVENTORY_GRPC_LOADER_OPTIONS,
          },
        }),
      },
      {
        name: BOOKING_GRPC_CLIENT,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: BOOKING_PACKAGE_NAME,
            protoPath: getBookingProtoPath(),
            url: bookingGrpcUrl(),
            loader: INVENTORY_GRPC_LOADER_OPTIONS,
          },
        }),
      },
    ]),
  ],
  controllers: [OperationsGrpcController],
  providers: [
    InventorySeatUsageClient,
    BookingCancellationClient,
    TimetableVersionService,
    OperationsAuditRepository,
    OperationsAuditService,
    OperationsRequestRepository,
    TimetablePublishRepository,
    TimetablePublishService,
    FareChangeRepository,
    FareChangeService,
    TripDisruptionRepository,
    TripDisruptionService,
    TripDisruptionOutcomeConsumer,
    TypeOrmProcessedEventStore,
    {
      provide: PROCESSED_EVENT_STORE,
      useExisting: TypeOrmProcessedEventStore,
    },
    {
      provide: EVENT_SUBSCRIPTIONS,
      useFactory: (consumer: TripDisruptionOutcomeConsumer) => [
        {
          eventType: TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
          version: TRIP_CANCELLATION_FINISHED_VERSION,
          queueName: CATALOG_TRIP_CANCELLATION_FINISHED_QUEUE,
          handler: consumer,
          retryIndefinitely: true,
        },
        {
          eventType: TRIP_DELAY_COUNTED_EVENT_TYPE,
          version: TRIP_DELAY_COUNTED_VERSION,
          queueName: CATALOG_TRIP_DELAY_COUNTED_QUEUE,
          handler: consumer,
          retryIndefinitely: true,
        },
      ],
      inject: [TripDisruptionOutcomeConsumer],
    },
    MessageRepublisher,
    EventFailureRouter,
    EventConsumerService,
  ],
  exports: [
    InventorySeatUsageClient,
    TimetableVersionService,
    OperationsAuditService,
    TimetablePublishService,
    FareChangeService,
    TripDisruptionService,
  ],
})
export class OperationsModule {}
