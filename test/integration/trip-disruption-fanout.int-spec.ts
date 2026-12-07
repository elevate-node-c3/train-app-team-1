import { randomUUID, generateKeyPairSync } from 'node:crypto';
import type { ClsService } from 'nestjs-cls';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CacheAsideService, RedisClientService } from '@app/common';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import { TypeOrmOutboxRepository } from '@app/messaging';
import {
  BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE,
  ErrorCode,
  TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE,
  TRIP_CANCELLATION_FINISHED_EVENT_TYPE,
  TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE,
  TRIP_CANCELLED_EVENT_TYPE,
  TRIP_DELAYED_EVENT_TYPE,
  TRIP_DELAY_COUNTED_EVENT_TYPE,
  TRIP_SEATS_CLOSED_EVENT_TYPE,
  cairoCivilDateOf,
  civilDateTimeOf,
} from '@app/contracts';

import {
  CATALOG_DATABASE_URL,
  catalogDataSource,
  closeCatalogDataSource,
  truncateCatalog,
} from './support/catalog-database.js';
import {
  closeInventoryDataSource,
  inventoryDataSource,
  truncateInventory,
} from './support/inventory-database.js';
import {
  closeBookingDataSource,
  bookingDataSource,
  truncateBooking,
} from './support/booking-database.js';
import {
  closePaymentDataSource,
  paymentDataSource,
  truncatePayment,
} from './support/payment-database.js';
import { truncateBounded } from './support/truncate.js';
import { migrations as notificationMigrations } from '../../apps/notification/src/database/migrations/index.js';
import { NotificationInboxEntity } from '../../apps/notification/src/modules/trip-notifications/entities/notification-inbox.entity.js';
import { PushDeliveryEntity } from '../../apps/notification/src/modules/trip-notifications/entities/push-delivery.entity.js';
import { TripReminderEntity } from '../../apps/notification/src/modules/trip-notifications/entities/trip-reminder.entity.js';
import { DevicePushTokenEntity } from '../../apps/notification/src/modules/trip-notifications/entities/device-push-token.entity.js';
import { DeliveryFailureEntity } from '../../apps/notification/src/modules/trip-notifications/entities/delivery-failure.entity.js';
import { TravellerProfileEntity } from '../../apps/notification/src/modules/profile-completed/entities/traveller-profile.entity.js';
import { NotificationInboxRepository } from '../../apps/notification/src/modules/trip-notifications/notification-inbox.repository.js';
import { PushSimulatorService } from '../../apps/notification/src/modules/trip-notifications/push-simulator.js';
import { TripDisruptionNotificationsService } from '../../apps/notification/src/modules/trip-notifications/services/trip-disruption-notifications.service.js';
import { UnreadCountService } from '../../apps/notification/src/modules/trip-notifications/services/unread-count.service.js';
import { BookingOutcomeNotificationsService } from '../../apps/notification/src/modules/trip-notifications/services/booking-outcome-notifications.service.js';
import { TripDisruptionNotificationsConsumer } from '../../apps/notification/src/modules/trip-notifications/trip-disruption-notifications.consumer.js';
import { RefundCompletedConsumer as NotificationRefundCompletedConsumer } from '../../apps/notification/src/modules/booking-outcomes/consumers/refund-completed.consumer.js';
import { TravellerProfileRepository } from '../../apps/notification/src/modules/profile-completed/traveller-profile.repository.js';
import { NotificationRecipientService } from '../../apps/notification/src/modules/booking-outcomes/notification-recipient.service.js';

import { OperationsRequestRepository } from '../../apps/catalog/src/modules/operations/repositories/operations-request.repository.js';
import { OperationsAuditRepository } from '../../apps/catalog/src/modules/operations/repositories/operations-audit.repository.js';
import { OperationsAuditService } from '../../apps/catalog/src/modules/operations/services/operations-audit.service.js';
import { TripDisruptionRepository as CatalogTripDisruptionRepository } from '../../apps/catalog/src/modules/operations/repositories/trip-disruption.repository.js';
import { TripDisruptionService as CatalogTripDisruptionService } from '../../apps/catalog/src/modules/operations/services/trip-disruption.service.js';
import { TripDisruptionOutcomeConsumer } from '../../apps/catalog/src/modules/operations/trip-disruption-outcome.consumer.js';
import { RouteVersionService } from '../../apps/catalog/src/modules/cache/route-version.service.js';
import { TripSearchRepository } from '../../apps/catalog/src/modules/trips/repositories/trip-search.repository.js';
import { CatalogReferenceRepository } from '../../apps/catalog/src/modules/trips/repositories/catalog-reference.repository.js';
import { TripDayService } from '../../apps/catalog/src/modules/trips/services/trip-day.service.js';
import { TripStopsRepository } from '../../apps/catalog/src/modules/trips/repositories/trip-stops.repository.js';
import { TripStopsService } from '../../apps/catalog/src/modules/trips/services/trip-stops.service.js';
import { TripSearchService } from '../../apps/catalog/src/modules/trips/services/trip-search.service.js';
import {
  SeatAvailabilityService,
  availabilityVersionCacheKey,
} from '../../apps/catalog/src/modules/trips/services/seat-availability.service.js';

import { SeatPlanRepository } from '../../apps/inventory/src/modules/seats/repositories/seat-plan.repository.js';
import { AvailabilityCountsRepository } from '../../apps/inventory/src/modules/seats/repositories/availability-counts.repository.js';
import { AvailabilityPublisher } from '../../apps/inventory/src/modules/seats/services/availability-publisher.service.js';
import { TripLifecycleConsumer } from '../../apps/inventory/src/modules/trip-lifecycle/trip-lifecycle.consumer.js';
import { HoldCoreRepository } from '../../apps/inventory/src/modules/seat-hold/hold-core.repository.js';

import { BookingDraftEntity } from '../../apps/booking/src/modules/draft/entities/booking-draft.entity.js';
import { TicketEntity } from '../../apps/booking/src/modules/flow/entities/ticket.entity.js';
import { BookingFlowRepository } from '../../apps/booking/src/modules/flow/repositories/booking-flow.repository.js';
import { TripDisruptionRepository as BookingTripDisruptionRepository } from '../../apps/booking/src/modules/flow/repositories/trip-disruption.repository.js';
import { TripDisruptionService as BookingTripDisruptionService } from '../../apps/booking/src/modules/flow/services/trip-disruption.service.js';
import { TripDisruptionConsumer as BookingTripDisruptionConsumer } from '../../apps/booking/src/modules/flow/consumers/trip-disruption.consumer.js';
import { RefundOutcomeConsumer } from '../../apps/booking/src/modules/flow/consumers/refund-outcome.consumer.js';
import { TicketIssuerService, TripCancelledMidConfirmationError } from '../../apps/booking/src/modules/flow/services/ticket-issuer.service.js';
import { TicketSignerService } from '../../apps/booking/src/modules/tickets/services/ticket-signer.service.js';
import { TicketsRepository } from '../../apps/booking/src/modules/tickets/tickets.repository.js';
import { TicketCancellationRepository } from '../../apps/booking/src/modules/flow/services/ticket-cancellation.repository.js';
import { TicketCancellationService } from '../../apps/booking/src/modules/flow/services/ticket-cancellation.service.js';
import { toTicketCard } from '../../apps/booking/src/modules/tickets/ticket-view.js';
import { allocateFeeSharesPiastres } from '../../apps/booking/src/modules/flow/booking-total.js';

import { PaymentChargeRepository } from '../../apps/payment/src/modules/charges/repositories/payment-charge.repository.js';
import { RefundRepository } from '../../apps/payment/src/modules/charges/repositories/refund.repository.js';
import { RefundAttemptRepository } from '../../apps/payment/src/modules/charges/repositories/refund-attempt.repository.js';
import { RefundService } from '../../apps/payment/src/modules/charges/services/refund.service.js';
import { TripCancellationRefundConsumer } from '../../apps/payment/src/modules/charges/consumers/trip-cancellation-refund.consumer.js';
import { RefundExecutionWorker } from '../../apps/payment/src/modules/charges/workers/refund-execution.worker.js';
import { RefundWebhookService } from '../../apps/payment/src/modules/charges/services/refund-webhook.service.js';
import { StripeEventRepository } from '../../apps/payment/src/modules/charges/repositories/stripe-event.repository.js';
import { StripeRateLimitedError } from '../../apps/payment/src/modules/cards/stripe-rate-limiter.js';

const NOTIFICATION_DATABASE_URL =
  process.env.NOTIFICATION_TEST_DATABASE_URL ??
  `postgres://notification:${process.env.NOTIFICATION_DB_PASSWORD ?? 'notification_dev'}@127.0.0.1:${
    process.env.POSTGRES_HOST_PORT ?? '15432'
  }/notification`;

let catalogDs: DataSource;
let inventoryDs: DataSource;
let bookingDs: DataSource;
let paymentDs: DataSource;
let notificationDs: DataSource;
let redis: RedisClientService;

const GOV_CAIRO = randomUUID();
const GOV_QALYUBIA = randomUUID();
const GOV_ALEX = randomUUID();
const CITY_CAIRO = randomUUID();
const CITY_BANHA = randomUUID();
const CITY_ALEX = randomUUID();
const STN_CAIRO = randomUUID();
const STN_BANHA = randomUUID();
const STN_ALEX = randomUUID();
const TRAIN_TYPE_ID = randomUUID();
const CLASS_FIRST = randomUUID();
const LAYOUT_ID = randomUUID();
const TRAIN_ID = randomUUID();
const TRAIN_RETURN_ID = randomUUID();
const TIMETABLE_ID = randomUUID();
const TIMETABLE_RETURN_ID = randomUUID();
const TRIP_916_ID = randomUUID();
const TRIP_917_LATE_ID = randomUUID();
const TRIP_918_RETURN_ID = randomUUID();
const OPERATOR_ID = randomUUID();

const clsStub = {
  get: () => 'corr-trip-disruption-int',
} as unknown as ClsService;

function makeSigner(): TicketSignerService {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.TICKET_SIGNING_PRIVATE_KEY = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  process.env.TICKET_SIGNING_PUBLIC_KEY = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  return new TicketSignerService();
}

describe('Trip disruption fan-out, delays, fees & notifications (integration)', () => {
  beforeAll(async () => {
    process.env.REDIS_URL = `redis://127.0.0.1:${process.env.REDIS_HOST_PORT ?? '16379'}`;
    // Sanity check we are strictly targeting localhost test catalog URL.
    expect(CATALOG_DATABASE_URL).toContain('127.0.0.1');

    catalogDs = await catalogDataSource();
    inventoryDs = await inventoryDataSource();
    bookingDs = await bookingDataSource();
    paymentDs = await paymentDataSource();
    notificationDs = new DataSource({
      type: 'postgres',
      url: NOTIFICATION_DATABASE_URL,
      synchronize: false,
      migrations: notificationMigrations,
      entities: [
        NotificationInboxEntity,
        PushDeliveryEntity,
        TripReminderEntity,
        TravellerProfileEntity,
        DevicePushTokenEntity,
        DeliveryFailureEntity,
      ],
    });
    await notificationDs.initialize();
    await notificationDs.runMigrations();

    redis = new RedisClientService();
    await redis.onModuleInit();

    await truncateCatalog(catalogDs);
    await truncateBounded(
      catalogDs,
      'catalog',
      'TRUNCATE TABLE outbox_event, processed_event',
    );
    await truncateInventory(inventoryDs);
    await truncateBooking(bookingDs);
    await truncatePayment(paymentDs);
    await truncateBounded(
      notificationDs,
      'notification',
      'TRUNCATE TABLE trip_reminder_ticket, trip_reminder, push_delivery, notification_inbox, device_push_token, notification_delivery_failure, traveller_profile, outbox_event, processed_event',
    );
  });

  afterAll(async () => {
    await redis?.onModuleDestroy();
    if (notificationDs?.isInitialized) await notificationDs.destroy();
    await closeCatalogDataSource();
    await closeInventoryDataSource();
    await closeBookingDataSource();
    await closePaymentDataSource();
  });

  it('executes full ENR delay + 400-ticket cancellation fan-out across catalog, inventory, booking, payment, and notification', async () => {
    // 1. Seed catalog reference topology + trips
    await catalogDs.query(
      `INSERT INTO governorate (id, name_en, name_ar, sort_order) VALUES
         ($1, 'Cairo', 'القاهرة', 1),
         ($2, 'Qalyubia', 'القليوبية', 2),
         ($3, 'Alexandria', 'الإسكندرية', 3)`,
      [GOV_CAIRO, GOV_QALYUBIA, GOV_ALEX],
    );
    await catalogDs.query(
      `INSERT INTO city (id, governorate_id, name_en, name_ar) VALUES
         ($1, $4, 'Cairo', 'القاهرة'),
         ($2, $5, 'Banha', 'بنها'),
         ($3, $6, 'Alexandria', 'الإسكندرية')`,
      [CITY_CAIRO, CITY_BANHA, CITY_ALEX, GOV_CAIRO, GOV_QALYUBIA, GOV_ALEX],
    );
    await catalogDs.query(
      `INSERT INTO station (id, city_id, name_en, name_ar) VALUES
         ($1, $4, 'Cairo Ramsis', 'القاهرة رمسيس'),
         ($2, $5, 'Banha', 'بنها'),
         ($3, $6, 'Alexandria', 'الإسكندرية')`,
      [STN_CAIRO, STN_BANHA, STN_ALEX, CITY_CAIRO, CITY_BANHA, CITY_ALEX],
    );
    await catalogDs.query(
      `INSERT INTO train_type (id, name_en, name_ar) VALUES ($1, 'Spanish Express', 'إسباني')`,
      [TRAIN_TYPE_ID],
    );
    await catalogDs.query(
      `INSERT INTO travel_class (id, name_en, name_ar) VALUES ($1, 'First Class', 'درجة أولى')`,
      [CLASS_FIRST],
    );
    await catalogDs.query(
      `INSERT INTO coach_layout (id, layout_name, rows) VALUES ($1, '48-Seat', $2::jsonb)`,
      [LAYOUT_ID, JSON.stringify([{ rowNumber: 1, leftSeats: ['1A', '1B'], rightSeats: ['1C', '1D'] }])],
    );
    const TRAIN_917_ID = randomUUID();
    await catalogDs.query(
      `INSERT INTO train (id, train_number, train_type_id) VALUES
         ($1, 916, $3),
         ($2, 917, $3),
         ($4, 918, $3)`,
      [TRAIN_ID, TRAIN_917_ID, TRAIN_TYPE_ID, TRAIN_RETURN_ID],
    );

    const TIMETABLE_917_ID = randomUUID();
    await catalogDs.query(
      `INSERT INTO timetable (id, train_id, version, running_days, effective_from, status) VALUES
         ($1, $2, 1, ARRAY[0,1,2,3,4,5,6], '2026-10-01', 'published'),
         ($3, $4, 1, ARRAY[0,1,2,3,4,5,6], '2026-10-01', 'published'),
         ($5, $6, 1, ARRAY[0,1,2,3,4,5,6], '2026-10-01', 'published')`,
      [TIMETABLE_ID, TRAIN_ID, TIMETABLE_RETURN_ID, TRAIN_RETURN_ID, TIMETABLE_917_ID, TRAIN_917_ID],
    );

    const nowMs = Date.now();
    // Future 916 run (starts 48h from now so cancellation window is open!)
    const trip916OriginDep = new Date(nowMs + 48 * 3_600_000);
    const trip916BanhaArr = new Date(nowMs + 48.75 * 3_600_000);
    const trip916BanhaDep = new Date(nowMs + 48.8 * 3_600_000);
    const trip916AlexArr = new Date(nowMs + 51 * 3_600_000);
    const serviceDate916 = cairoCivilDateOf(trip916OriginDep);

    // Near-departure 917 run (starts in 25m -> inside 2h window at Banha = 45m away, delayed past midnight)
    const lateDateBase = new Date(nowMs + 72 * 3_600_000);
    const lateDateStr = cairoCivilDateOf(lateDateBase);
    // Build departure at 23:40 Cairo time on `lateDateStr` so +65m pushes past midnight!
    const lateOriginDep = new Date(`${lateDateStr}T23:20:00+02:00`);
    const lateBanhaDep = new Date(`${lateDateStr}T23:40:00+02:00`);
    const lateAlexArr = new Date(lateBanhaDep.getTime() + 90 * 60_000);

    const compSnapshot = JSON.stringify([
      {
        position: 1,
        coachNumber: 1,
        travelClass: { id: CLASS_FIRST, nameEn: 'First Class', nameAr: 'درجة أولى' },
        coachLayout: { id: LAYOUT_ID, layoutName: '48-Seat', rows: [{ rowNumber: 1, leftSeats: ['1A', '1B'], rightSeats: ['1C', '1D'] }] },
      },
    ]);
    await catalogDs.query(
      `INSERT INTO dated_trip (id, timetable_id, train_id, service_date, status, timetable_version, composition_snapshot) VALUES
         ($1, $4, $5, $6, 'published', 1, $11::jsonb),
         ($2, $12, $7, $8, 'published', 1, $11::jsonb),
         ($3, $9, $10, $6, 'published', 1, $11::jsonb)`,
      [
        TRIP_916_ID,
        TRIP_917_LATE_ID,
        TRIP_918_RETURN_ID,
        TIMETABLE_ID,
        TRAIN_ID,
        serviceDate916,
        TRAIN_917_ID,
        lateDateStr,
        TIMETABLE_RETURN_ID,
        TRAIN_RETURN_ID,
        compSnapshot,
        TIMETABLE_917_ID,
      ],
    );

    await catalogDs.query(
      `INSERT INTO trip_stop (id, trip_id, station_id, position, arrival_at, departure_at) VALUES
         ($1, $2, $3, 1, NULL, $4),
         ($5, $2, $6, 2, $7, $8),
         ($9, $2, $10, 3, $11, NULL)`,
      [
        randomUUID(),
        TRIP_916_ID,
        STN_CAIRO,
        trip916OriginDep,
        randomUUID(),
        STN_BANHA,
        trip916BanhaArr,
        trip916BanhaDep,
        randomUUID(),
        STN_ALEX,
        trip916AlexArr,
      ],
    );

    await catalogDs.query(
      `INSERT INTO trip_stop (id, trip_id, station_id, position, arrival_at, departure_at) VALUES
         ($1, $2, $3, 1, NULL, $4),
         ($5, $2, $6, 2, $7, $8),
         ($9, $2, $10, 3, $11, NULL)`,
      [
        randomUUID(),
        TRIP_917_LATE_ID,
        STN_CAIRO,
        lateOriginDep,
        randomUUID(),
        STN_BANHA,
        new Date(lateBanhaDep.getTime() - 2 * 60_000),
        lateBanhaDep,
        randomUUID(),
        STN_ALEX,
        lateAlexArr,
      ],
    );

    await catalogDs.query(
      `INSERT INTO fare (id, train_id, travel_class_id, origin_station_id, destination_station_id, amount_piastres, effective_from) VALUES
         ($1, $3, $4, $5, $6, 6550, '2026-01-01T00:00:00Z'),
         ($2, $3, $4, $7, $6, 5000, '2026-01-01T00:00:00Z'),
         ($8, $9, $4, $5, $6, 6550, '2026-01-01T00:00:00Z'),
         ($10, $9, $4, $7, $6, 5000, '2026-01-01T00:00:00Z')`,
      [
        randomUUID(),
        randomUUID(),
        TRAIN_ID,
        CLASS_FIRST,
        STN_CAIRO,
        STN_ALEX,
        STN_BANHA,
        randomUUID(),
        TRAIN_917_ID,
        randomUUID(),
      ],
    );

    const cacheAside = new CacheAsideService(redis);
    // 2. Seed inventory trip 916 via production TripLifecycleConsumer + seats + 1 held & 1 sold occupation
    const inventoryInit = new DataSourceInitializer(inventoryDs);
    const inventoryUow = new TypeOrmUnitOfWork(inventoryInit);
    const inventoryOutbox = new TypeOrmOutboxRepository(inventoryInit);
    const inventoryConsumer = new TripLifecycleConsumer(
      new SeatPlanRepository(),
      inventoryUow,
      inventoryOutbox,
      new AvailabilityPublisher(
        inventoryOutbox,
        new AvailabilityCountsRepository(),
      ),
    );

    await inventoryConsumer.handle({
      id: randomUUID(),
      type: 'catalog.trip.published',
      version: 1,
      occurredAt: new Date().toISOString(),
      correlationId: 'seed-inv-916',
      producer: 'catalog',
      payload: {
        tripId: TRIP_916_ID,
        trainId: TRAIN_ID,
        trainNumber: 916,
        trainType: { id: TRAIN_TYPE_ID, nameEn: 'Spanish Express', nameAr: 'إسباني' },
        serviceDate: serviceDate916,
        timetableVersion: 1,
        capacity: 4,
        stops: [
          { stationId: STN_CAIRO, position: 1, arrivalAt: null, departureAt: trip916OriginDep.toISOString() },
          { stationId: STN_BANHA, position: 2, arrivalAt: trip916BanhaArr.toISOString(), departureAt: trip916BanhaDep.toISOString() },
          { stationId: STN_ALEX, position: 3, arrivalAt: trip916AlexArr.toISOString(), departureAt: null },
        ],
        coaches: [
          {
            position: 1,
            coachNumber: 1,
            travelClass: { id: CLASS_FIRST, nameEn: 'First Class', nameAr: 'درجة أولى' },
            coachLayout: { id: LAYOUT_ID, layoutName: '48-Seat', rows: [{ rowNumber: 1, leftSeats: ['1A', '1B'], rightSeats: ['1C', '1D'] }] },
          },
        ],
      },
    });

    const invSeats: { id: string; seat_number: string }[] = await inventoryDs.query(
      `SELECT id, seat_number FROM trip_seat WHERE trip_id = $1 ORDER BY seat_number`,
      [TRIP_916_ID],
    );
    const seatHeldId = invSeats[0].id;
    const seatSoldId = invSeats[1].id;
    const holdGroupId = randomUUID();
    const soldGroupId = randomUUID();
    await inventoryDs.query(
      `INSERT INTO seat_hold_group (id, booking_key, owner_id, request_fingerprint, state, settlement_outcome, version, extension_used, expires_at, released_at, created_at, updated_at) VALUES
         ($1, $2, $3, 'fp-held', 'held', NULL, 1, false, now() + interval '15 minutes', NULL, now(), now()),
         ($4, $5, $6, 'fp-sold', 'sold', 'SOLD', 1, false, NULL, NULL, now(), now())`,
      [holdGroupId, randomUUID(), randomUUID(), soldGroupId, randomUUID(), randomUUID()],
    );
    await inventoryDs.query(
      `INSERT INTO seat_hold_leg
         (id, hold_id, trip_id, travel_class_id, origin_station_id,
          destination_station_id, origin_position, destination_position,
          segment, outcome, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 3, '[1,3)'::int4range,
               'SAME_COACH', now())`,
      [
        randomUUID(),
        holdGroupId,
        TRIP_916_ID,
        CLASS_FIRST,
        STN_CAIRO,
        STN_ALEX,
      ],
    );
    await inventoryDs.query(
      `INSERT INTO seat_occupation (id, trip_seat_id, trip_id, segment, state, hold_expires_at, hold_id) VALUES
         ($1, $2, $3, '[1,3)'::int4range, 'held', now() + interval '15 minutes', $4),
         ($5, $6, $3, '[1,3)'::int4range, 'sold', NULL, $7)`,
      [randomUUID(), seatHeldId, TRIP_916_ID, holdGroupId, randomUUID(), seatSoldId, soldGroupId],
    );

    // 3. Instantiate real services across catalog, inventory, booking, payment, notification
    const catalogInit = new DataSourceInitializer(catalogDs);
    const catalogUow = new TypeOrmUnitOfWork(catalogInit);
    const catalogOutbox = new TypeOrmOutboxRepository(catalogInit);
    const routeVersion = new RouteVersionService(redis);
    const tripStopsRepo = new TripStopsRepository(catalogDs);
    const tripStopsService = new TripStopsService(tripStopsRepo, cacheAside);
    const tripSearchRepo = new TripSearchRepository(catalogDs);
    const tripDayService = new TripDayService(
      tripSearchRepo,
      cacheAside,
      routeVersion,
    );
    const tripSearchService = new TripSearchService(
      tripSearchRepo,
      new CatalogReferenceRepository(catalogDs),
      new SeatAvailabilityService(cacheAside),
      tripDayService,
      { record: vi.fn().mockResolvedValue(undefined) } as never,
    );
    const opsAuditRepo = new OperationsAuditRepository(catalogDs);
    const opsAuditService = new OperationsAuditService(opsAuditRepo);
    const catalogDisruptionRepo = new CatalogTripDisruptionRepository(catalogDs);
    const catalogDisruptionService = new CatalogTripDisruptionService(
      catalogDisruptionRepo,
      new OperationsRequestRepository(catalogDs),
      opsAuditService,
      routeVersion,
      tripStopsService,
      catalogUow,
      catalogOutbox,
      clsStub,
      undefined,
      cacheAside,
      redis,
      () => new Date(),
    );
    const catalogOutcomeConsumer = new TripDisruptionOutcomeConsumer(opsAuditRepo);

    // Warm caches in real Redis before cancel!
    await tripStopsService.stops({
      tripId: TRIP_916_ID,
      originStationId: STN_CAIRO,
      destinationStationId: STN_ALEX,
    });
    const preSearch = await tripSearchService.search(
      {
        originStationId: STN_CAIRO,
        destinationStationId: STN_ALEX,
        departureDate: serviceDate916,
        travelClassId: CLASS_FIRST,
        language: 'en',
      },
      new Date(),
      null,
    );
    expect(preSearch.trips.map((t) => t.tripId)).toContain(TRIP_916_ID);
    const availKey = availabilityVersionCacheKey(TRIP_916_ID);
    await cacheAside.set(availKey, 1, 300);
    if (redis.isAvailable()) {
      expect(await cacheAside.get(availKey)).toBe(1);
    }

    const holdCoreRepo = new HoldCoreRepository();

    const bookingInit = new DataSourceInitializer(bookingDs);
    const bookingUow = new TypeOrmUnitOfWork(bookingInit);
    const bookingOutbox = new TypeOrmOutboxRepository(bookingInit);
    const bookingFlowRepo = new BookingFlowRepository(
      bookingDs.getRepository(BookingDraftEntity),
      bookingDs.getRepository(TicketEntity),
    );
    const bookingDisruptionRepo = new BookingTripDisruptionRepository(
      bookingDs.getRepository(TicketEntity),
    );
    const bookingFlowStub = { compensate: vi.fn().mockResolvedValue(undefined) };
    const bookingDisruptionService = new BookingTripDisruptionService(
      bookingDisruptionRepo,
      bookingFlowRepo,
      bookingFlowStub as never,
      bookingUow,
      bookingOutbox,
    );
    const bookingDisruptionConsumer = new BookingTripDisruptionConsumer(
      bookingDisruptionService,
    );
    const signer = makeSigner();
    signer.onModuleInit();
    const ticketIssuer = new TicketIssuerService(signer);
    const ticketsRepo = new TicketsRepository(
      bookingDs.getRepository(TicketEntity),
    );

    const paymentInit = new DataSourceInitializer(paymentDs);
    const paymentUow = new TypeOrmUnitOfWork(paymentInit);
    const paymentOutbox = new TypeOrmOutboxRepository(paymentInit);
    const chargeRepo = new PaymentChargeRepository(paymentDs.getRepository(
      (await import('../../apps/payment/src/modules/charges/entities/payment-charge.entity.js')).PaymentChargeEntity,
    ));
    const refundRepo = new RefundRepository(paymentDs.getRepository(
      (await import('../../apps/payment/src/modules/charges/entities/refund.entity.js')).RefundEntity,
    ));
    const refundAttemptRepo = new RefundAttemptRepository(paymentDs.getRepository(
      (await import('../../apps/payment/src/modules/charges/entities/refund-attempt.entity.js')).RefundAttemptEntity,
    ));
    const refundService = new RefundService(
      refundRepo,
      refundAttemptRepo,
      chargeRepo,
      paymentUow,
      paymentOutbox,
    );
    const paymentTripCancelConsumer = new TripCancellationRefundConsumer(refundService);

    let fail429First = true;
    const closedCardAccounts = new Set<string>();
    const stripeRefundCalls = new Map<string, number>();
    const fakeStripeService = {
      createRefund: vi.fn(async (input: { idempotencyKey: string; metadata: { booking_reference: string; ticket_id: string | null } }) => {
        const count = (stripeRefundCalls.get(input.idempotencyKey) ?? 0) + 1;
        stripeRefundCalls.set(input.idempotencyKey, count);
        if (fail429First && count === 1 && input.metadata.ticket_id) {
          fail429First = false;
          throw new StripeRateLimitedError(1);
        }
        const [refundRow] = await paymentDs.query(
          `SELECT account_id FROM refund WHERE booking_reference = $1 AND ticket_id = $2`,
          [input.metadata.booking_reference, input.metadata.ticket_id],
        );
        if (refundRow && closedCardAccounts.has(refundRow.account_id)) {
          const { StripeRefundRejectedError } = await import('../../apps/payment/src/modules/cards/services/stripe.service.js');
          throw new StripeRefundRejectedError('card_declined', 'Card is closed', true);
        }
        return {
          stripeRefundId: `re_${input.idempotencyKey}`,
          status: 'succeeded',
        };
      }),
      retrieveRefund: vi.fn(),
    };
    const refundWorker = new RefundExecutionWorker(
      refundRepo,
      refundAttemptRepo,
      chargeRepo,
      fakeStripeService as never,
      paymentUow,
      paymentOutbox,
    );
    const stripeEventRepo = new StripeEventRepository(paymentDs.getRepository(
      (await import('../../apps/payment/src/modules/charges/entities/stripe-event.entity.js')).StripeEventEntity,
    ));
    const refundWebhookService = new RefundWebhookService(
      stripeEventRepo,
      refundRepo,
      refundAttemptRepo,
      chargeRepo,
      fakeStripeService as never,
      paymentUow,
      paymentOutbox,
    );
    const bookingRefundOutcomeConsumer = new RefundOutcomeConsumer(
      bookingFlowRepo,
      ticketsRepo,
      bookingUow,
      bookingOutbox,
      bookingDisruptionService,
    );

    const notificationInit = new DataSourceInitializer(notificationDs);
    const notificationUow = new TypeOrmUnitOfWork(notificationInit);
    const notificationOutbox = new TypeOrmOutboxRepository(notificationInit);
    const inboxRepo = new NotificationInboxRepository(
      notificationDs.getRepository(NotificationInboxEntity),
      notificationDs.getRepository(PushDeliveryEntity),
      notificationDs.getRepository(TripReminderEntity),
      notificationDs.getRepository(DevicePushTokenEntity),
      notificationDs.getRepository(DeliveryFailureEntity),
    );
    const emailsSent: { to: string; subject: string; text: string }[] = [];
    const emailSenderStub = {
      send: vi.fn(async (msg: { to: string; subject: string; text: string }) => {
        emailsSent.push(msg);
      }),
    };
    const recipientsService = new NotificationRecipientService(
      new TravellerProfileRepository(notificationDs),
      {} as never,
      clsStub,
    );
    // Redis reports unavailable, so the count comes straight from Postgres and
    // the assertions below stay exact rather than depending on a cache.
    const unreadCount = new UnreadCountService(
      { get: async () => null, increment: async () => null } as never,
      { isAvailable: () => false } as never,
      inboxRepo,
    );
    const notificationDisruptionService = new TripDisruptionNotificationsService(
      inboxRepo,
      recipientsService,
      emailSenderStub as never,
      new PushSimulatorService(inboxRepo),
      notificationUow,
      notificationOutbox,
      unreadCount,
    );
    const notificationDisruptionConsumer = new TripDisruptionNotificationsConsumer(
      notificationDisruptionService,
    );
    // Real fan-out: this exercises the inbox entry and push alongside the email.
    const bookingOutcomeNotifications = new BookingOutcomeNotificationsService(
      inboxRepo,
      new PushSimulatorService(inboxRepo),
      notificationUow,
      unreadCount,
    );
    const notificationRefundCompletedConsumer = new NotificationRefundCompletedConsumer(
      recipientsService,
      emailSenderStub as never,
      bookingOutcomeNotifications,
    );

    // 4. Test fee shares exactness via real TicketIssuerService (3 x 6550 EGP + 1376 fee = 21026)
    const feeAccount = randomUUID();
    const feeBooking = randomUUID();
    await notificationDs.query(
      `INSERT INTO traveller_profile (account_id, email, language, created_at, updated_at)
       VALUES ($1, 'fee-check@example.com', 'en', now(), now())`,
      [feeAccount],
    );
    await bookingDs.query(
      `INSERT INTO booking_draft (
         id, user_id, idempotency_key, status, flow_state, fare_total_piastres,
         booking_fee_piastres, total_piastres, payment_reference,
         passenger_snapshot, quoted_legs, settled_seats, travel_class, saga_step,
         settlement_outcome
       ) VALUES ($1, $2, $3, 'PENDING', 'confirming', 19650, 1376, 21026, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, 'settled', 'sold')`,
      [
        feeBooking,
        feeAccount,
        `idem-${feeBooking}`,
        feeBooking,
        JSON.stringify([
          { passengerRef: 'p1', displayName: 'Alice', maskedNationalId: '1234' },
          { passengerRef: 'p2', displayName: 'Bob', maskedNationalId: '2345' },
          { passengerRef: 'p3', displayName: 'Cara', maskedNationalId: '3456' },
        ]),
        JSON.stringify([
          {
            tripId: TRIP_916_ID,
            trainNumber: 916,
            trainType: { en: 'Express', ar: 'سريع' },
            fare: { amountMinor: 6550, currency: 'EGP' },
            departure: {
              stationId: STN_CAIRO,
              name: { en: 'Cairo', ar: 'القاهرة' },
              at: civilDateTimeOf(trip916OriginDep),
            },
            arrival: {
              stationId: STN_ALEX,
              name: { en: 'Alexandria', ar: 'الإسكندرية' },
              at: civilDateTimeOf(trip916AlexArr),
            },
          },
        ]),
        JSON.stringify([
          { passengerRef: 'p1', tripId: TRIP_916_ID, coachNumber: 1, seatNumber: '1', tripSeatId: randomUUID(), outcome: 'EXACT', label: '' },
          { passengerRef: 'p2', tripId: TRIP_916_ID, coachNumber: 1, seatNumber: '2', tripSeatId: randomUUID(), outcome: 'EXACT', label: '' },
          { passengerRef: 'p3', tripId: TRIP_916_ID, coachNumber: 1, seatNumber: '3', tripSeatId: randomUUID(), outcome: 'EXACT', label: '' },
        ]),
        JSON.stringify({ id: CLASS_FIRST, name: { en: 'First Class', ar: 'درجة أولى' } }),
      ],
    );
    await paymentDs.query(
      `INSERT INTO payment_charge (id, booking_reference, idempotency_key, amount_piastres, currency, status, stripe_payment_intent_id)
       VALUES ($1, $1, $2, 21026, 'EGP', 'succeeded', $3)`,
      [feeBooking, `charge-${feeBooking}`, `pi_${feeBooking}`],
    );
    const feeBookingDraft = await bookingDs
      .getRepository(BookingDraftEntity)
      .findOneByOrFail({ id: feeBooking });
    const issuedFeeTickets = await bookingUow.withTransaction((ctx) =>
      ticketIssuer.issue(ctx, feeBookingDraft),
    );
    await bookingDs.query(
      `UPDATE booking_draft SET status = 'CONFIRMED', flow_state = 'confirmed', tickets_issued_at = now() WHERE id = $1`,
      [feeBooking],
    );
    expect(issuedFeeTickets.map((t) => t.feeSharePiastres)).toEqual([459, 459, 458]);
    expect(
      issuedFeeTickets.reduce((s, t) => s + t.feeSharePiastres, 0),
    ).toBe(1376);

    // 5. Seed 149 additional bookings (remaining 397 tickets -> total 400 tickets / 150 bookings) on 916
    // Booking #2 has a pre-cancelled BOOK-4 ticket + 1 active ticket; Booking #3 is a round trip; 2 accounts have closed cards.
    const accountPool = [feeAccount];
    for (let i = 1; i < 150; i += 1) {
      const acc = randomUUID();
      accountPool.push(acc);
      if (i <= 2) closedCardAccounts.add(acc);
      await notificationDs.query(
        `INSERT INTO traveller_profile (account_id, email, language, created_at, updated_at)
         VALUES ($1, $2, $3, now(), now())`,
        [acc, `traveller-${i}@example.com`, i % 2 === 0 ? 'ar' : 'en'],
      );
    }

    let createdTickets = 3; // already issued 3 on feeBooking
    const bookingTicketTargets: number[] = [0]; // index 0 already created
    // Remaining 397 active tickets across bookings 1..149:
    for (let i = 1; i < 150; i += 1) {
      bookingTicketTargets[i] = i <= 49 ? 3 : i <= 148 ? 2 : 52;
    }
    // Fix exact sum to 397: 49*3 (147) + 99*2 (198) = 345, leaving 52 for booking 149 -> total = 3 + 397 = 400!
    for (let i = 1; i < 150; i += 1) {
      const count = bookingTicketTargets[i];
      const bookingId = randomUUID();
      const accountId = accountPool[i];
      const fareEach = 6550;
      const fareTotal = count * fareEach;
      const fee = Math.floor((fareTotal * 7 + 50) / 100);
      const total = fareTotal + fee;
      const shares = allocateFeeSharesPiastres(
        Array(count).fill(fareEach),
        fee,
      );

      await bookingDs.query(
        `INSERT INTO booking_draft (id, user_id, idempotency_key, status, flow_state, booking_code, fare_total_piastres, booking_fee_piastres, total_piastres, payment_reference)
         VALUES ($1, $2, $3, 'CONFIRMED', 'confirmed', $4, $5, $6, $7, $8)`,
        [
          bookingId,
          accountId,
          `idem-${bookingId}`,
          `BK${String(i).padStart(4, '0')}`,
          fareTotal,
          fee,
          total,
          bookingId,
        ],
      );
      await paymentDs.query(
        `INSERT INTO payment_charge (id, booking_reference, idempotency_key, amount_piastres, currency, status, stripe_payment_intent_id)
         VALUES ($1, $1, $2, $3, 'EGP', 'succeeded', $4)`,
        [bookingId, `charge-${bookingId}`, total, `pi_${bookingId}`],
      );

      const snapshot = {
        bookingCode: `BK${String(i).padStart(4, '0')}`,
        passengerName: `Pax ${i}`,
        nationalIdLast4: '9999',
        trainNumber: 916,
        trainType: { en: 'Express', ar: 'سريع' },
        travelClass: { id: CLASS_FIRST, name: { en: 'First Class', ar: 'درجة أولى' } },
        boarding: { stationId: STN_CAIRO, name: { en: 'Cairo', ar: 'القاهرة' }, at: civilDateTimeOf(trip916OriginDep) },
        alighting: { stationId: STN_ALEX, name: { en: 'Alexandria', ar: 'الإسكندرية' }, at: civilDateTimeOf(trip916AlexArr) },
        durationMinutes: 135,
        farePiastres: fareEach,
      };

      for (let t = 0; t < count; t += 1) {
        const [{ n }] = await bookingDs.query(`SELECT nextval('ticket_number_seq')::text AS n`);
        await bookingDs.query(
          `INSERT INTO ticket (id, booking_reference, passenger_ref, trip_id, ticket_number, coach_number, seat_number, owner_id, snapshot, departs_at, arrives_at, qr_payload, fee_share_piastres)
           VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8::jsonb, $9, $10, $11, $12)`,
          [
            randomUUID(),
            bookingId,
            `p-${i}-${t}`,
            TRIP_916_ID,
            `TKT-${n}`,
            `S${t + 1}`,
            accountId,
            JSON.stringify(snapshot),
            trip916OriginDep,
            trip916AlexArr,
            `qr-${bookingId}-${t}`,
            shares[t],
          ],
        );
        createdTickets += 1;
      }

      // Booking 2 gets an already-cancelled BOOK-4 ticket that must NOT receive another refund or fee refund!
      if (i === 2) {
        const [{ n }] = await bookingDs.query(`SELECT nextval('ticket_number_seq')::text AS n`);
        await bookingDs.query(
          `INSERT INTO ticket (id, booking_reference, passenger_ref, trip_id, ticket_number, coach_number, seat_number, owner_id, snapshot, departs_at, arrives_at, qr_payload, status, status_reason, refund_status, refund_piastres, fee_share_piastres)
           VALUES ($1, $2, 'prior-cancel', $3, $4, 1, '9Z', $5, $6::jsonb, $7, $8, 'qr-prior', 'cancelled', 'TRAVELLER_CANCELLED', 'refunded', 6550, 458)`,
          [
            randomUUID(),
            bookingId,
            TRIP_916_ID,
            `TKT-${n}`,
            accountId,
            JSON.stringify(snapshot),
            trip916OriginDep,
            trip916AlexArr,
          ],
        );
      }

      // Booking 3 gets a second active leg (return train 918) which must stay active!
      if (i === 3) {
        const [{ n }] = await bookingDs.query(`SELECT nextval('ticket_number_seq')::text AS n`);
        await bookingDs.query(
          `INSERT INTO ticket (id, booking_reference, passenger_ref, trip_id, ticket_number, coach_number, seat_number, owner_id, snapshot, departs_at, arrives_at, qr_payload, fee_share_piastres)
           VALUES ($1, $2, 'ret-0', $3, $4, 1, '8A', $5, $6::jsonb, $7, $8, 'qr-ret', 459)`,
          [
            randomUUID(),
            bookingId,
            TRIP_918_RETURN_ID,
            `TKT-${n}`,
            accountId,
            JSON.stringify(snapshot),
            new Date(nowMs + 96 * 3_600_000),
            new Date(nowMs + 98 * 3_600_000),
          ],
        );
      }
    }
    expect(createdTickets).toBe(400);

    // Pre-payment draft D on 916 + delay ticket on 917 inside 2-hour window
    const prePayDraftId = randomUUID();
    await bookingDs.query(
      `INSERT INTO booking_draft (id, user_id, idempotency_key, status, flow_state, hold_id, hold_intent)
       VALUES ($1, $2, $3, 'PENDING', 'seats_held', $4, $5::jsonb)`,
      [
        prePayDraftId,
        feeAccount,
        `pre-${prePayDraftId}`,
        randomUUID(),
        JSON.stringify({ legs: [{ tripId: TRIP_916_ID }], passengerRefs: ['p1'] }),
      ],
    );

    const delayNow = new Date(lateBanhaDep.getTime() - 90 * 60_000); // 90m before Banha departure
    const delayTicketBanhaId = randomUUID();
    const delayTicketCairoOnlyId = randomUUID();
    const delayBookingId = randomUUID();
    const delayEarlyBookingId = randomUUID();
    await bookingDs.query(
      `INSERT INTO booking_draft (id, user_id, idempotency_key, status, flow_state, booking_code, payment_reference)
       VALUES ($1, $2, $3, 'CONFIRMED', 'confirmed', 'DLY001', $1),
              ($4, $5, $6, 'CONFIRMED', 'confirmed', 'DLY002', $4)`,
      [
        delayBookingId,
        feeAccount,
        `idem-${delayBookingId}`,
        delayEarlyBookingId,
        accountPool[1],
        `idem-${delayEarlyBookingId}`,
      ],
    );
    await bookingDs.query(
      `INSERT INTO ticket (id, booking_reference, passenger_ref, trip_id, ticket_number, coach_number, seat_number, owner_id, snapshot, departs_at, arrives_at, qr_payload, fee_share_piastres) VALUES
         ($1, $2, 'd1', $3, 'TKT-DLY-1', 1, '1A', $4, $5::jsonb, $6, $7, 'qr-dly-1', 350),
         ($8, $9, 'd2', $3, 'TKT-DLY-2', 1, '1B', $10, $11::jsonb, $12, $13, 'qr-dly-2', 350)`,
      [
        delayTicketBanhaId,
        delayBookingId,
        TRIP_917_LATE_ID,
        feeAccount,
        JSON.stringify({
          bookingCode: 'DLY001',
          passengerName: 'Delay Pax',
          nationalIdLast4: '1111',
          trainNumber: 917,
          trainType: { en: 'Express', ar: 'سريع' },
          travelClass: { id: CLASS_FIRST, name: { en: 'First Class', ar: 'درجة أولى' } },
          boarding: { stationId: STN_BANHA, name: { en: 'Banha', ar: 'بنها' }, at: civilDateTimeOf(lateBanhaDep) },
          alighting: { stationId: STN_ALEX, name: { en: 'Alexandria', ar: 'الإسكندرية' }, at: civilDateTimeOf(lateAlexArr) },
          durationMinutes: 90,
          farePiastres: 5000,
        }),
        lateBanhaDep,
        lateAlexArr,
        delayTicketCairoOnlyId,
        delayEarlyBookingId,
        accountPool[1],
        JSON.stringify({
          bookingCode: 'DLY002',
          passengerName: 'Early Pax',
          nationalIdLast4: '2222',
          trainNumber: 917,
          trainType: { en: 'Express', ar: 'سريع' },
          travelClass: { id: CLASS_FIRST, name: { en: 'First Class', ar: 'درجة أولى' } },
          boarding: { stationId: STN_CAIRO, name: { en: 'Cairo', ar: 'القاهرة' }, at: civilDateTimeOf(lateOriginDep) },
          alighting: { stationId: STN_BANHA, name: { en: 'Banha', ar: 'بنها' }, at: civilDateTimeOf(new Date(lateBanhaDep.getTime() - 2 * 60_000)) },
          durationMinutes: 18,
          farePiastres: 2000,
        }),
        lateOriginDep,
        new Date(lateBanhaDep.getTime() - 2 * 60_000),
      ],
    );
    await notificationDs.query(
      `INSERT INTO trip_reminder (id, booking_reference, ticket_id, trip_id, account_id, boarding_station_id, destination_station_id, scheduled_departure_at, effective_departure_at, remind_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, 'scheduled')`,
      [
        randomUUID(),
        delayBookingId,
        delayTicketBanhaId,
        TRIP_917_LATE_ID,
        feeAccount,
        STN_BANHA,
        STN_ALEX,
        lateBanhaDep,
        new Date(lateBanhaDep.getTime() - 24 * 3_600_000),
      ],
    );

    // 6. Execute +45m then +20m delay from Banha on Train 917 (past midnight)
    const d1 = await catalogDisruptionService.delayTrip(
      { tripId: TRIP_917_LATE_ID, fromStationId: STN_BANHA, delayMinutes: 45, reason: 'signal fault' },
      'delay-idem-1',
      OPERATOR_ID,
    );
    expect(d1.cumulativeDelayAtStopMinutes).toBe(45);
    const d2 = await catalogDisruptionService.delayTrip(
      { tripId: TRIP_917_LATE_ID, fromStationId: STN_BANHA, delayMinutes: 20, reason: 'signal fault' },
      'delay-idem-2',
      OPERATOR_ID,
    );
    expect(d2.cumulativeDelayAtStopMinutes).toBe(65);
    const banhaStopAfter = d2.stops.find((s) => s.stationId === STN_BANHA)!;
    const alexStopAfter = d2.stops.find((s) => s.stationId === STN_ALEX)!;
    expect(banhaStopAfter.arrivalDelayMinutes).toBe(0);
    expect(banhaStopAfter.departureDelayMinutes).toBe(65);
    expect(alexStopAfter.arrivalDelayMinutes).toBe(65);

    // Search stays on scheduled civil date `lateDateStr` even though delayed departure is past midnight!
    const delayedSearch = await tripSearchService.search(
      {
        originStationId: STN_BANHA,
        destinationStationId: STN_ALEX,
        departureDate: lateDateStr,
        travelClassId: CLASS_FIRST,
        language: 'en',
      },
      new Date(),
      null,
    );
    expect(delayedSearch.trips[0].tripId).toBe(TRIP_917_LATE_ID);
    expect(delayedSearch.trips[0].departureDelayMinutes).toBe(65);

    // Relay catalog.trip.delayed -> booking & notification
    const delayOutbox = await catalogDs.query(
      `SELECT id, event_type, event_version, payload, correlation_id, producer, occurred_at
         FROM outbox_event WHERE event_type = $1 ORDER BY occurred_at ASC`,
      [TRIP_DELAYED_EVENT_TYPE],
    );
    expect(delayOutbox).toHaveLength(2);
    for (const row of delayOutbox) {
      const env = {
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      };
      await bookingDisruptionConsumer.handle(env);
      await notificationDisruptionConsumer.handle(env);
    }

    // Relay booking.trip-affected-by-delay & trip-delay.counted
    const delayAffectedEvents = await bookingDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [BOOKING_AFFECTED_BY_DELAY_EVENT_TYPE],
    );
    // Only Banha-boarding pax was affected across both delays (seq 1 +45m and seq 2 +20m); Cairo->Banha pax was unaffected!
    expect(delayAffectedEvents).toHaveLength(2);
    expect(
      delayAffectedEvents.every(
        (e: { payload: { bookingReference: string } }) =>
          e.payload.bookingReference === delayBookingId,
      ),
    ).toBe(true);

    for (const row of delayAffectedEvents) {
      await notificationDisruptionConsumer.handle({
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      });
    }
    const [reminderAfter] = await notificationDs.query(
      `SELECT boarding_delay_minutes, effective_departure_at, scheduled_departure_at FROM trip_reminder WHERE ticket_id = $1`,
      [delayTicketBanhaId],
    );
    expect(Number(reminderAfter.boarding_delay_minutes)).toBe(65);
    expect(
      new Date(reminderAfter.effective_departure_at).getTime() -
        new Date(reminderAfter.scheduled_departure_at).getTime(),
    ).toBe(65 * 60_000);

    // BOOK-4 preview for delayed Banha ticket inside 2h window -> FULL 5000 (fee NOT refunded)
    const ticketCancelSvc = new TicketCancellationService(
      new TicketCancellationRepository(bookingDs.getRepository(TicketEntity)),
      bookingFlowRepo,
      bookingUow,
      bookingOutbox,
      () => delayNow,
    );
    const delayPreview = await ticketCancelSvc.preview(delayTicketBanhaId, feeAccount);
    expect(delayPreview).toEqual({ allowed: true, tier: 'FULL', refundPiastres: 5000, code: '' });

    // Printed snapshot & QR never mutated by delay (BR-37)
    const [delayedTicketRow] = await bookingDs.query(
      `SELECT qr_payload, boarding_delay_minutes FROM ticket WHERE id = $1`,
      [delayTicketBanhaId],
    );
    expect(delayedTicketRow.qr_payload).toBe('qr-dly-1');
    expect(Number(delayedTicketRow.boarding_delay_minutes)).toBe(65);

    // Audit count recorded for delay
    const delayCountedRows = await bookingDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [TRIP_DELAY_COUNTED_EVENT_TYPE],
    );
    for (const row of delayCountedRows) {
      await catalogOutcomeConsumer.handle({
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      });
    }

    // 7. Cancel Train 916 (ENR single action -> 202 semantics + idempotent retry + leaves search + invalidates Redis)
    const cancelRes = await catalogDisruptionService.cancelTrip(
      { tripId: TRIP_916_ID, reason: 'track maintenance' },
      'cancel-idem-1',
      OPERATOR_ID,
    );
    expect(cancelRes.alreadyCancelled).toBe(false);
    expect(cancelRes.tripId).toBe(TRIP_916_ID);
    const cancelRetry = await catalogDisruptionService.cancelTrip(
      { tripId: TRIP_916_ID, reason: 'track maintenance' },
      'cancel-idem-retry',
      OPERATOR_ID,
    );
    expect(cancelRetry.alreadyCancelled).toBe(true);
    expect(cancelRetry.cancellationId).toBe(cancelRes.cancellationId);

    // The same key replays the stored response instead of reading the trip
    // row, which is a different branch and the one that serves a timed-out
    // retry. It is only meaningful if the saved fields survive the round trip.
    const cancelSameKey = await catalogDisruptionService.cancelTrip(
      { tripId: TRIP_916_ID, reason: 'track maintenance' },
      'cancel-idem-1',
      OPERATOR_ID,
    );
    expect(cancelSameKey.cancellationId).toBe(cancelRes.cancellationId);
    expect(cancelSameKey.tripId).toBe(TRIP_916_ID);
    expect(cancelSameKey.trainNumber).toBe(cancelRes.trainNumber);

    // Delaying cancelled trip refused
    await expect(
      catalogDisruptionService.delayTrip(
        { tripId: TRIP_916_ID, fromStationId: STN_BANHA, delayMinutes: 15 },
        'delay-cancelled',
        OPERATOR_ID,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.TRIP_ALREADY_CANCELLED });

    // Search Cairo -> Alex on serviceDate916 is empty with SEARCH_EMPTY_REASON_NO_TRIPS_ON_DATE
    const postSearch = await tripSearchService.search(
      {
        originStationId: STN_CAIRO,
        destinationStationId: STN_ALEX,
        departureDate: serviceDate916,
        travelClassId: CLASS_FIRST,
        language: 'en',
      },
      new Date(),
      null,
    );
    expect(postSearch.trips).toHaveLength(0);
    expect(postSearch.emptyResult?.reason).toBeDefined();
    // Cancellation bumps the availability version, moving readers to fresh
    // segment keys; the old version key itself is retained.
    if (redis.isAvailable()) {
      expect(await cacheAside.get(availKey)).toBe(2);
    }

    // 8. Inventory closes trip, releases holds, leaves sold seat untouched, refuses subsequent hold from DB
    const [tripCancelEventRow] = await catalogDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [TRIP_CANCELLED_EVENT_TYPE],
    );
    const tripCancelEnv = {
      id: tripCancelEventRow.id,
      type: tripCancelEventRow.event_type,
      version: tripCancelEventRow.event_version,
      payload: tripCancelEventRow.payload,
      correlationId: tripCancelEventRow.correlation_id,
      producer: tripCancelEventRow.producer,
      occurredAt: new Date(tripCancelEventRow.occurred_at).toISOString(),
    };
    await inventoryConsumer.handle(tripCancelEnv);

    const [invTrip] = await inventoryDs.query(
      `SELECT status, closed_reason FROM inventory_trip WHERE id = $1`,
      [TRIP_916_ID],
    );
    expect(invTrip.status).toBe('closed');
    expect(invTrip.closed_reason).toBe('cancelled');
    const [heldOcc] = await inventoryDs.query(
      `SELECT state, released_at FROM seat_occupation WHERE trip_seat_id = $1`,
      [seatHeldId],
    );
    expect(heldOcc.state).toBe('released');
    const [soldOcc] = await inventoryDs.query(
      `SELECT state FROM seat_occupation WHERE trip_seat_id = $1`,
      [seatSoldId],
    );
    expect(soldOcc.state).toBe('sold');
    await expect(
      inventoryUow.withTransaction((ctx) =>
        holdCoreRepo.resolveLegFacts(ctx, [
          { tripId: TRIP_916_ID, travelClassId: CLASS_FIRST, originStationId: STN_CAIRO, destinationStationId: STN_ALEX },
        ]),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.TRIP_CANCELLED });

    // 9. Booking fans out voiding across 400 tickets / 150 bookings + mid-payment check + BOOK-4 refusal
    await bookingDisruptionConsumer.handle(tripCancelEnv);

    const [prePayAfter] = await bookingDs.query(
      `SELECT flow_state, status, cancellation_reason_key FROM booking_draft WHERE id = $1`,
      [prePayDraftId],
    );
    expect(prePayAfter.flow_state).toBe('failed');
    expect(prePayAfter.cancellation_reason_key).toBe('REASON_TRIP_CANCELLED_BY_ENR');

    // Mid-payment race throws TripCancelledMidConfirmationError
    await expect(
      bookingUow.withTransaction((ctx) => ticketIssuer.issue(ctx, feeBookingDraft)),
    ).rejects.toBeInstanceOf(TripCancelledMidConfirmationError);

    // Relay seatsClosed to booking
    const [seatsClosedEventRow] = await inventoryDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [TRIP_SEATS_CLOSED_EVENT_TYPE],
    );
    await bookingDisruptionConsumer.handle({
      id: seatsClosedEventRow.id,
      type: seatsClosedEventRow.event_type,
      version: seatsClosedEventRow.event_version,
      payload: seatsClosedEventRow.payload,
      correlationId: seatsClosedEventRow.correlation_id,
      producer: seatsClosedEventRow.producer,
      occurredAt: new Date(seatsClosedEventRow.occurred_at).toISOString(),
    });

    const progressMid = await bookingDisruptionService.getCancellationProgress({
      tripId: TRIP_916_ID,
    });
    expect(progressMid.progress.totalTickets).toBe(400);
    expect(progressMid.progress.totalBookings).toBe(150);
    expect(progressMid.progress.voidedTickets).toBe(400);
    expect(progressMid.progress.pendingCount).toBe(400);
    expect(progressMid.progress.finished).toBe(false);
    expect(progressMid.progress.seatsClosed).toBe(true);

    // Traveller reads voided tickets under Canceled ("In Progress" / "Refund date: Pending")
    const feeCardRows = await ticketsRepo.page({
      ownerId: feeAccount,
      statuses: ['cancelled', 'voided'],
      asOf: new Date(),
      after: null,
      limit: 10,
    });
    expect(feeCardRows).toHaveLength(3);
    const card0 = toTicketCard(feeCardRows[0].ticket, new Date());
    expect(card0.refundStatus).toBe('In Progress');
    expect(card0.refundDate).toBe('Pending');
    expect(card0.allowedActions.share).toBe(false);
    expect(card0.allowedActions.download).toBe(false);

    // BOOK-4 confirm on voided ticket refuses with TRIP_CANCELLED
    await expect(
      ticketCancelSvc.preview(issuedFeeTickets[0].id, feeAccount),
    ).rejects.toMatchObject({ code: ErrorCode.TRIP_CANCELLED });

    // Round-trip return ticket stayed active
    const [returnTicketRow] = await bookingDs.query(
      `SELECT status FROM ticket WHERE trip_id = $1`,
      [TRIP_918_RETURN_ID],
    );
    expect(returnTicketRow.status).toBe('active');

    // 10. Payment intakes all 150 voided bookings (duplicate delivery idempotent!), handles 429 retry + 2 card_declined failures
    const voidedBookingEvents = await bookingDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [TRIP_CANCELLATION_BOOKING_VOIDED_EVENT_TYPE],
    );
    expect(voidedBookingEvents).toHaveLength(150);

    for (const row of voidedBookingEvents) {
      await paymentTripCancelConsumer.handle({
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      });
    }
    // Replay first booking event -> 0 duplicate refunds
    await paymentTripCancelConsumer.handle({
      id: randomUUID(),
      type: voidedBookingEvents[0].event_type,
      version: voidedBookingEvents[0].event_version,
      payload: voidedBookingEvents[0].payload,
      correlationId: voidedBookingEvents[0].correlation_id,
      producer: voidedBookingEvents[0].producer,
      occurredAt: new Date().toISOString(),
    });

    const [refundCountRow] = await paymentDs.query(
      `SELECT COUNT(*)::int AS cnt FROM refund WHERE source = 'trip_cancellation'`,
    );
    expect(Number(refundCountRow.cnt)).toBe(400);

    // Drain all 400 refund attempts (including retrying the 429 attempt back from queued -> submitted)
    await paymentDs.query(`UPDATE refund_attempt SET next_attempt_at = now()`);
    while (true) {
      const n = await refundWorker.runOnce(100);
      await paymentDs.query(`UPDATE refund_attempt SET next_attempt_at = now() WHERE status = 'queued'`);
      if (n === 0) break;
    }

    // Deliver succeeded webhook for every submitted attempt
    const submittedAttempts = await paymentDs.query(
      `SELECT a.id AS attempt_id, a.refund_id, a.stripe_refund_id, r.booking_reference, r.ticket_id, r.amount_piastres
         FROM refund_attempt a
         JOIN refund r ON r.id = a.refund_id
        WHERE a.status = 'submitted'`,
    );
    for (const att of submittedAttempts) {
      await refundWebhookService.record({
        id: `evt_${att.stripe_refund_id}`,
        type: 'refund.updated',
        data: {
          object: {
            id: att.stripe_refund_id,
            status: 'succeeded',
            amount: att.amount_piastres,
            currency: 'egp',
            metadata: {
              refund_id: att.refund_id,
              attempt_id: att.attempt_id,
              booking_reference: att.booking_reference,
              scope: 'ticket',
              ticket_id: att.ticket_id,
            },
          },
        },
      } as never);
    }
    while ((await refundWebhookService.processPending(100)) > 0) {}

    // Relay all 400 refund outcome events (succeeded & failed) back to booking
    const refundOutcomeEvents = await paymentDs.query(
      `SELECT * FROM outbox_event WHERE event_type IN ('payment.refund.completed', 'payment.refund.failed')`,
    );
    expect(refundOutcomeEvents).toHaveLength(400);
    for (const row of refundOutcomeEvents) {
      const env = {
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      };
      await bookingRefundOutcomeConsumer.handle(env);
      // Notification's RefundCompletedConsumer skips source === 'trip_cancellation' (no extra email!)
      if (row.event_type === 'payment.refund.completed') {
        const res = await notificationRefundCompletedConsumer.handle(env);
        expect(res).toEqual({
          status: 'skipped',
          skipReason: 'handled_by_trip_cancellation_notification',
        });
      }
    }

    // Fan-out is now FINISHED even BEFORE notification consumers run!
    const progressBeforeNotif = await bookingDisruptionService.getCancellationProgress({
      cancellationId: cancelRes.cancellationId,
    });
    expect(progressBeforeNotif.progress.finished).toBe(true);
    expect(progressBeforeNotif.progress.refundedCount).toBe(394);
    expect(progressBeforeNotif.progress.failedCount).toBe(6); // bookings 1 & 2 had 3 tickets each = 6 closed-card tickets
    expect(progressBeforeNotif.progress.pendingCount).toBe(0);
    expect(progressBeforeNotif.progress.notifiedBookings).toBe(0);

    // Audit outcome reaches catalog with exact count 400
    const [finishedOutbox] = await bookingDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [TRIP_CANCELLATION_FINISHED_EVENT_TYPE],
    );
    await catalogOutcomeConsumer.handle({
      id: finishedOutbox.id,
      type: finishedOutbox.event_type,
      version: finishedOutbox.event_version,
      payload: finishedOutbox.payload,
      correlationId: finishedOutbox.correlation_id,
      producer: finishedOutbox.producer,
      occurredAt: new Date(finishedOutbox.occurred_at).toISOString(),
    });
    const [auditRow] = await catalogDs.query(
      `SELECT COALESCE(o.tickets_affected, a.tickets_affected)::int AS tickets_affected
         FROM operations_audit a
         LEFT JOIN operations_audit_outcome o ON o.audit_id = a.id
        WHERE a.id = $1`,
      [finishedOutbox.payload.auditId],
    );
    expect(Number(auditRow.tickets_affected)).toBe(400);

    // 11. Notification recovers and delivers 1 email + 1 inbox + 1 push per booking (150), reporting notifiedBookings = 150
    for (const row of voidedBookingEvents) {
      await notificationDisruptionConsumer.handle({
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      });
    }
    const notifiedEvents = await notificationDs.query(
      `SELECT * FROM outbox_event WHERE event_type = $1`,
      [TRIP_CANCELLATION_NOTIFIED_EVENT_TYPE],
    );
    expect(notifiedEvents).toHaveLength(150);
    for (const row of notifiedEvents) {
      await bookingDisruptionConsumer.handle({
        id: row.id,
        type: row.event_type,
        version: row.event_version,
        payload: row.payload,
        correlationId: row.correlation_id,
        producer: row.producer,
        occurredAt: new Date(row.occurred_at).toISOString(),
      });
    }

    const progressFinal = await bookingDisruptionService.getCancellationProgress({
      cancellationId: cancelRes.cancellationId,
    });
    expect(progressFinal.progress.finished).toBe(true);
    expect(progressFinal.progress.notifiedBookings).toBe(150);

    const feeInbox = await inboxRepo.listInbox({
      accountId: feeAccount,
      limit: 10,
      language: 'en',
    });
    // The fee account owns the delayed 917 booking too, and each delay
    // sequence is its own notification: seq 1 (+45), seq 2 (+20), then the
    // cancellation of its 916 booking.
    expect(feeInbox.items).toHaveLength(3);
    expect(await inboxRepo.getUnreadCount(feeAccount)).toBe(3);
    await inboxRepo.markRead(feeAccount, feeInbox.items[0].id);
    expect(await inboxRepo.getUnreadCount(feeAccount)).toBe(2);
  });
});
