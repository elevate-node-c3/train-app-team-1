import { Module } from '@nestjs/common';
import {
  ClientsModule,
  Transport,
  type ClientGrpc,
} from '@nestjs/microservices';
import {
  BOOKING_PACKAGE_NAME,
  BOOKING_SERVICE_NAME,
  getBookingProtoPath,
  TICKET_CANCELLED_EVENT_TYPE,
  TICKET_CANCELLED_VERSION,
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
} from '@app/contracts';
import { MessagingModule, OutboxModule } from '@app/messaging';
import { EventConsumerService } from '@app/messaging/consumer/event-consumer.service.js';
import { EventFailureRouter } from '@app/messaging/consumer/event-failure-router.js';
import type { EventHandlerPort } from '@app/messaging/consumer/event-handler.port.js';
import {
  EVENT_SUBSCRIPTIONS,
  type EventSubscription,
} from '@app/messaging/consumer/event-subscription.js';
import { MessageRepublisher } from '@app/messaging/consumer/message-republisher.js';
import { PROCESSED_EVENT_STORE } from '@app/messaging/consumer/processed-event.port.js';
import { TypeOrmProcessedEventStore } from '@app/messaging/consumer/typeorm-processed-event.store.js';

import { bookingGrpcUrl } from '../../config/reconciliation.settings.js';
import { CardsModule } from '../cards/cards.module.js';
import { TicketCancelledConsumer } from './consumers/ticket-cancelled.consumer.js';
import { TripCancellationRefundConsumer } from './consumers/trip-cancellation-refund.consumer.js';
import { PaymentDoubleService } from './services/payment-double.service.js';
import { PaymentIntentService } from './services/payment-intent.service.js';
import {
  BOOKING_RECONCILIATION_CLIENT,
  StripeReconciliationService,
} from './services/stripe-reconciliation.service.js';
import { PaymentGrpcController } from './payment.grpc.controller.js';
import { ChargesPersistenceModule } from './charges-persistence.module.js';
import { PaymentRecoveryWorker } from './payment-recovery.worker.js';
import { RefundService } from './services/refund.service.js';
import { RefundExecutionWorker } from './workers/refund-execution.worker.js';
import { StripeReconciliationWorker } from './workers/stripe-reconciliation.worker.js';
import { RefundOperationsService } from './operations/refund-operations.service.js';
import {
  PAYMENT_TICKET_CANCELLED_QUEUE,
  TicketCancelledTopologyService,
} from './ticket-cancelled.topology.js';

const BOOKING_GRPC_CLIENT = Symbol('PAYMENT_BOOKING_GRPC_CLIENT');

export const PAYMENT_TRIP_CANCELLED_BOOKING_QUEUE =
  'payment.booking.trip-cancellation.booking-voided';

/** One queue per event type; parseEventEnvelope rejects other types. */
export function createTicketCancelledSubscriptions(
  ticketCancelled: EventHandlerPort,
  tripCancellationBookingVoided?: EventHandlerPort,
): EventSubscription[] {
  const subs: EventSubscription[] = [
    {
      eventType: TICKET_CANCELLED_EVENT_TYPE,
      version: TICKET_CANCELLED_VERSION,
      queueName: PAYMENT_TICKET_CANCELLED_QUEUE,
      handler: ticketCancelled,
    },
  ];
  if (tripCancellationBookingVoided) {
    subs.push({
      eventType: TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
      version: TRIP_CANCELLATION_BOOKING_VOIDED_VERSION,
      queueName: PAYMENT_TRIP_CANCELLED_BOOKING_QUEUE,
      handler: tripCancellationBookingVoided,
      retryIndefinitely: true,
    });
  }
  return subs;
}

/** Owns charges and their refunds, including async ticket cancellation. */
@Module({
  imports: [
    MessagingModule,
    CardsModule,
    ChargesPersistenceModule,
    OutboxModule,
    ClientsModule.registerAsync([
      {
        name: BOOKING_GRPC_CLIENT,
        useFactory: () => ({
          transport: Transport.GRPC,
          options: {
            package: BOOKING_PACKAGE_NAME,
            protoPath: getBookingProtoPath(),
            url: bookingGrpcUrl(),
            loader: { enums: String, arrays: true },
          },
        }),
      },
    ]),
  ],
  controllers: [PaymentGrpcController],
  providers: [
    PaymentDoubleService,
    PaymentIntentService,
    PaymentRecoveryWorker,
    RefundService,
    RefundExecutionWorker,
    StripeReconciliationService,
    StripeReconciliationWorker,
    RefundOperationsService,
    {
      provide: BOOKING_RECONCILIATION_CLIENT,
      inject: [BOOKING_GRPC_CLIENT],
      useFactory: (client: ClientGrpc) =>
        client.getService(BOOKING_SERVICE_NAME),
    },
    TicketCancelledTopologyService,
    TicketCancelledConsumer,
    TripCancellationRefundConsumer,
    TypeOrmProcessedEventStore,
    {
      provide: PROCESSED_EVENT_STORE,
      useExisting: TypeOrmProcessedEventStore,
    },
    {
      provide: EVENT_SUBSCRIPTIONS,
      useFactory: createTicketCancelledSubscriptions,
      inject: [TicketCancelledConsumer, TripCancellationRefundConsumer],
    },
    MessageRepublisher,
    EventFailureRouter,
    EventConsumerService,
  ],
  exports: [
    TicketCancelledTopologyService,
    TicketCancelledConsumer,
    TripCancellationRefundConsumer,
    StripeReconciliationService,
  ],
})
export class ChargesModule {}
