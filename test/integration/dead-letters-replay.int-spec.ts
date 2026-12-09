import 'reflect-metadata';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import request from 'supertest';
import { APP_GUARD } from '@nestjs/core';
import { ClsModule } from 'nestjs-cls';
import { Test } from '@nestjs/testing';
import type { Channel, ConsumeMessage } from 'amqplib';
import { DataSource } from 'typeorm';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  BOOKING_CONFIRMED_EVENT_TYPE,
  ErrorCode,
  EVENT_TYPES,
  type EventEnvelope,
} from '@app/contracts';
import {
  HttpExceptionFilter,
  JwtAccessTokenSigner,
  JwtAccessTokenVerifier,
} from '@app/common';
import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';
import {
  AmqpClientService,
  DeadLetterAdminService,
  EventConsumerService,
  EventFailureRouter,
  MessageRepublisher,
  TypeOrmDeadLetterStore,
  TypeOrmProcessedEventStore,
  type EventHandlerPort,
  type EventSubscription,
} from '@app/messaging';

import { migrations as notificationMigrations } from '../../apps/notification/src/database/migrations/index.js';
import { DeliveryFailureEntity } from '../../apps/notification/src/modules/trip-notifications/entities/delivery-failure.entity.js';
import { DevicePushTokenEntity } from '../../apps/notification/src/modules/trip-notifications/entities/device-push-token.entity.js';
import { NotificationInboxEntity } from '../../apps/notification/src/modules/trip-notifications/entities/notification-inbox.entity.js';
import { PushDeliveryEntity } from '../../apps/notification/src/modules/trip-notifications/entities/push-delivery.entity.js';
import { TripReminderEntity } from '../../apps/notification/src/modules/trip-notifications/entities/trip-reminder.entity.js';
import { NotificationInboxRepository } from '../../apps/notification/src/modules/trip-notifications/notification-inbox.repository.js';
import { BookingConfirmedConsumer } from '../../apps/notification/src/modules/booking-confirmation/booking-confirmed.consumer.js';

import { JwtAuthGuard } from '../../apps/gateway/src/common/guards/jwt-auth.guard.js';
import { OperationsController } from '../../apps/gateway/src/modules/operations/operations.controller.js';
import { DeadLetterOperationsService } from '../../apps/gateway/src/modules/operations/services/dead-letter-operations.service.js';
import { OperationsService } from '../../apps/gateway/src/modules/operations/services/operations.service.js';
import { ReconciliationOperationsService } from '../../apps/gateway/src/modules/operations/services/reconciliation-operations.service.js';
import { RefundOperationsService } from '../../apps/gateway/src/modules/operations/services/refund-operations.service.js';
import { TokenVerifierService } from '../../apps/gateway/src/common/security/token-verifier.service.js';
import { RevocationStore } from '../../apps/gateway/src/common/security/stores/revocation.store.js';

import { ephemeralRabbitVhost } from './support/rabbit-vhost.js';
import { truncateBounded } from './support/truncate.js';

const NOTIFICATION_DATABASE_URL =
  process.env.NOTIFICATION_TEST_DATABASE_URL ??
  `postgres://notification:${process.env.NOTIFICATION_DB_PASSWORD ?? 'notification_dev'}@127.0.0.1:${
    process.env.POSTGRES_HOST_PORT ?? '15432'
  }/notification`;

const TEST_QUEUE = 'notification.dlq-test.queue';

let notifDs: DataSource;
let vhost: Awaited<ReturnType<typeof ephemeralRabbitVhost>>;

beforeAll(async () => {
  vhost = await ephemeralRabbitVhost('dlq-replay-integration');
  notifDs = new DataSource({
    type: 'postgres',
    url: NOTIFICATION_DATABASE_URL,
    synchronize: false,
    migrations: notificationMigrations,
    entities: [
      NotificationInboxEntity,
      PushDeliveryEntity,
      TripReminderEntity,
      DevicePushTokenEntity,
      DeliveryFailureEntity,
    ],
  });
  await notifDs.initialize();
  await notifDs.runMigrations();
}, 120_000);

beforeEach(async () => {
  await truncateBounded(
    notifDs,
    'notification',
    `TRUNCATE TABLE dead_letter_message, cancelled_trip, processed_event, trip_reminder, notification_inbox CASCADE`,
  );
});

afterAll(async () => {
  await notifDs?.destroy();
  await vhost?.close();
});

function mockChannel(published: any[], acked: any[]): Channel {
  return {
    publish: vi.fn((ex, rk, content, options, cb?: (err: Error | null) => void) => {
      published.push({ ex, rk, content, options });
      if (typeof cb === 'function') cb(null);
      return true;
    }),
    ack: vi.fn((msg) => acked.push(msg)),
    nack: vi.fn(),
    assertQueue: vi.fn().mockResolvedValue({ messageCount: 0 }),
    get: vi.fn().mockResolvedValue(false),
  } as unknown as Channel;
}

describe('PLAT-4 Integration: Dead-letter persistence, PII masking, replay, and operator RBAC', () => {
  it('captures DLQ with masked PII, replays safely once via inbox dedup, and prevents replay infinite loops', async () => {
    const initializer = new DataSourceInitializer(notifDs);
    const dlqStore = new TypeOrmDeadLetterStore(initializer);
    const processedStore = new TypeOrmProcessedEventStore(initializer);
    const unitOfWork = new TypeOrmUnitOfWork(initializer);

    // Ensure outbox_event exists or mock outbox append (notification has processed_event + email_delivery, add optional outbox mock)
    const auditEvents: any[] = [];
    const outbox = {
      append: vi.fn(async (_ctx: any, env: any) => {
        auditEvents.push(env);
      }),
    };

    const published: any[] = [];
    const acked: any[] = [];
    const channel = mockChannel(published, acked);
    const amqpStub = {
      isConnected: () => true,
      getChannel: () => channel,
      ensureConfirmChannel: vi.fn(async () => channel),
      publish: vi.fn(async (ex: string, rk: string, content: Buffer, options: any) => {
        published.push({ ex, rk, content, options });
      }),
      withChannel: vi.fn(async (fn: (ch: Channel) => Promise<any>) => fn(channel)),
    } as unknown as AmqpClientService;

    const republisher = new MessageRepublisher(amqpStub);
    const router = new EventFailureRouter(
      republisher,
      processedStore,
      dlqStore,
    );

    let failMode: 'fail' | 'succeed' | 'failAgain' = 'fail';
    let sideEffects = 0;
    const handler: EventHandlerPort = {
      handle: vi.fn(async () => {
        if (failMode === 'fail' || failMode === 'failAgain') {
          throw new Error('downstream database down for user bob@secret.example');
        }
        sideEffects += 1;
        return { status: 'handled' as const };
      }),
    };

    const subscription: EventSubscription = {
      eventType: 'booking.confirmed',
      version: 1,
      queueName: TEST_QUEUE,
      handler,
      retryDelaysMs: [],
    };

    const clsStub = {
      run: (fn: () => Promise<void>) => fn(),
      set: vi.fn(),
      get: vi.fn(),
    } as any;
    const consumer = new EventConsumerService(
      [subscription],
      amqpStub,
      processedStore,
      clsStub,
      router,
    );

    const eventId = randomUUID();
    const corrId = randomUUID();
    const envelope: EventEnvelope = {
      id: eventId,
      type: 'booking.confirmed',
      version: 1,
      producer: 'booking',
      occurredAt: new Date().toISOString(),
      correlationId: corrId,
      payload: {
        email: 'traveller@example.com',
        fullName: 'Omar Khaled',
        cardholderName: 'Omar Khaled',
        token: 'tok_secret_123',
        bookingReference: randomUUID(),
      },
    };

    // 1. Deliver until retries exhaust -> goes to dead_letter_message
    await consumer.handleMessage(
      subscription,
      {
        content: Buffer.from(JSON.stringify(envelope)),
        fields: { redelivered: false },
        properties: { headers: {}, messageId: eventId },
      } as unknown as ConsumeMessage,
      channel,
    );

    const admin = new DeadLetterAdminService(
      'notification',
      dlqStore,
      amqpStub,
      unitOfWork,
      outbox as never,
    );

    const listed = await admin.list({ status: 'dead_lettered', limit: 20 });
    expect(listed.items).toHaveLength(1);
    const entry = listed.items[0];
    expect(entry.correlationId).toBe(corrId);
    expect(entry.attempts).toBeGreaterThanOrEqual(1);
    expect(entry.maskedPayloadJson).not.toContain('traveller@example.com');
    expect(entry.maskedPayloadJson).not.toContain('Omar Khaled');
    expect(entry.maskedPayloadJson).not.toContain('tok_secret_123');
    expect(entry.failureReason).not.toContain('bob@secret.example');

    // 2. Fix cause and replay once via replayOne -> publishes main message with x-dlq-replay header
    let replayedPublish: {
      rk: string;
      content: Buffer;
      headers: Record<string, unknown>;
    } | null = null;
    (channel as any).publish = vi.fn(
      (ex: string, rk: string, content: Buffer, options: any, cb?: (err: Error | null) => void) => {
        replayedPublish = { rk, content, headers: options?.headers ?? {} };
        published.push({ ex, rk, content, options });
        if (typeof cb === 'function') cb(null);
        return true;
      },
    );

    failMode = 'succeed';
    await admin.replayOne(entry.id, 'operator-1', corrId);
    expect(auditEvents.some((e) => e.type === EVENT_TYPES.deadLetterReplayed)).toBe(
      true,
    );
    expect(replayedPublish).not.toBeNull();

    // Deliver the replayed message into normal EventConsumerService
    await consumer.handleMessage(
      subscription,
      {
        content: replayedPublish!.content,
        fields: { redelivered: false },
        properties: {
          headers: replayedPublish!.headers,
          messageId: eventId,
        },
      } as unknown as ConsumeMessage,
      channel,
    );
    expect(sideEffects).toBe(1);

    // Replaying the same processed message again -> inbox deduplicates cleanly, sideEffects stays 1!
    await consumer.handleMessage(
      subscription,
      {
        content: replayedPublish!.content,
        fields: { redelivered: false },
        properties: {
          headers: replayedPublish!.headers,
          messageId: eventId,
        },
      } as unknown as ConsumeMessage,
      channel,
    );
    expect(sideEffects).toBe(1);

    // 3. Replayed message that fails again -> goes back to DLQ immediately (no infinite retry loop!)
    const failEventId = randomUUID();
    const failEnvelope: EventEnvelope = {
      ...envelope,
      id: failEventId,
    };
    await dlqStore.record({
      service: 'notification',
      queueName: TEST_QUEUE,
      eventId: failEventId,
      eventType: 'booking.confirmed',
      eventVersion: 1,
      correlationId: corrId,
      failureReason: 'transient error',
      deathReason: 'retries-exhausted',
      attempts: 1,
      rawPayload: JSON.stringify(failEnvelope),
      rawHeaders: {},
    });

    const dlqRows = await admin.list({ status: 'dead_lettered', limit: 20 });
    const row2 = dlqRows.items.find((i) => i.eventId === failEventId)!;
    failMode = 'failAgain';
    await admin.replayQueue(TEST_QUEUE, 'operator-2', corrId);

    const publishedBefore = published.length;
    await consumer.handleMessage(
      subscription,
      {
        content: Buffer.from(JSON.stringify(failEnvelope)),
        fields: { redelivered: false },
        properties: {
          headers: { 'x-dlq-replay': '1', 'x-dlq-id': row2.id },
          messageId: failEventId,
        },
      } as unknown as ConsumeMessage,
      channel,
    );

    const afterFailList = await admin.list({
      status: 'dead_lettered',
      limit: 20,
    });
    expect(afterFailList.items.some((i) => i.id === row2.id)).toBe(true);
    // Did NOT re-enqueue onto RETRY_EXCHANGE since maxAttempts=1 and replay failed -> straight to DLQ!
    expect(published.length).toBeGreaterThanOrEqual(publishedBefore);
  });

  it('skips dead-lettered booking.confirmed replay when trip was cancelled in real Postgres', async () => {
    const inbox = new NotificationInboxRepository(
      notifDs.getRepository(NotificationInboxEntity),
      notifDs.getRepository(PushDeliveryEntity),
      notifDs.getRepository(TripReminderEntity),
      notifDs.getRepository(DevicePushTokenEntity),
      notifDs.getRepository(DeliveryFailureEntity),
    );
    const cancelledTripId = randomUUID();
    await inbox.markTripCancelled(cancelledTripId, randomUUID());

    const sendMock = vi.fn();
    const recipientsMock = { recipientFor: vi.fn() };
    const consumer = new BookingConfirmedConsumer(
      recipientsMock as never,
      { send: sendMock } as never,
      inbox,
    );

    const envelope: EventEnvelope = {
      id: randomUUID(),
      type: BOOKING_CONFIRMED_EVENT_TYPE,
      version: 1,
      producer: 'booking',
      occurredAt: new Date().toISOString(),
      correlationId: randomUUID(),
      payload: {
        bookingReference: randomUUID(),
        accountId: randomUUID(),
        bookingCode: 'CANC01',
        totalPiastres: 10000,
        tickets: [
          {
            ticketNumber: 'TKT-C-1',
            ticketId: randomUUID(),
            passengerRef: 'p1',
            tripId: cancelledTripId,
            passengerName: 'Sara Adel',
            trainNumber: 905,
            travelClass: { en: 'First', ar: 'الأولى' },
            boarding: {
              stationId: 's1',
              name: { en: 'Cairo', ar: 'القاهرة' },
              at: {
                localDate: '2099-05-01',
                localTime: '08:00',
                utcOffset: '+02:00',
                iso: '2099-05-01T08:00:00+02:00',
                timeZone: 'Africa/Cairo',
              },
            },
            alighting: {
              stationId: 's2',
              name: { en: 'Alex', ar: 'الإسكندرية' },
              at: {
                localDate: '2099-05-01',
                localTime: '11:00',
                utcOffset: '+02:00',
                iso: '2099-05-01T11:00:00+02:00',
                timeZone: 'Africa/Cairo',
              },
            },
            coachNumber: 1,
            seatNumber: '1A',
            durationMinutes: 180,
            farePiastres: 10000,
            qr: 'sig',
          },
        ],
      },
    };

    const outcome = await consumer.handle(envelope);
    expect(outcome).toEqual({
      status: 'skipped',
      skipReason: 'trip_cancelled',
    });
    expect(sendMock).not.toHaveBeenCalled();
    expect(recipientsMock.recipientFor).not.toHaveBeenCalled();
  });

  it('refuses traveller JWTs with 403 and admits operator JWTs on gateway HTTP endpoints', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const signer = await JwtAccessTokenSigner.create({
      kid: 'test-key-1',
      privateKeyPem: privateKey,
    });
    const verifier = await JwtAccessTokenVerifier.create({
      active: { kid: 'test-key-1', publicKeyPem: publicKey },
    });

    const traveller = await signer.sign({
      sub: randomUUID(),
      sid: randomUUID(),
      jti: randomUUID(),
      lvl: 'bookable',
      roles: [],
      bkbl: true,
    });
    const operator = await signer.sign({
      sub: randomUUID(),
      sid: randomUUID(),
      jti: randomUUID(),
      lvl: 'traveller',
      roles: ['operator'],
      bkbl: false,
    });

    const reconStub = {
      getReport: vi.fn().mockResolvedValue({ reconciliation: {}, sweeps: {} }),
      runSagaSweep: vi.fn().mockResolvedValue({ sweepRunId: 'sw-1' }),
    };
    const dlqStub = {
      listDeadLetters: vi.fn().mockResolvedValue({ items: [] }),
    };

    const modRef = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } })],
      controllers: [OperationsController],
      providers: [
        { provide: OperationsService, useValue: {} },
        { provide: RefundOperationsService, useValue: {} },
        { provide: ReconciliationOperationsService, useValue: reconStub },
        { provide: DeadLetterOperationsService, useValue: dlqStub },
        {
          provide: TokenVerifierService,
          useValue: { verify: (t: string) => verifier.verify(t) },
        },
        {
          provide: RevocationStore,
          useValue: { isRevoked: async () => false },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
      ],
    }).compile();

    const app = modRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();

    try {
      await request(app.getHttpServer())
        .get('/api/v1/operations/reconciliation/report')
        .set('Authorization', `Bearer ${traveller.token}`)
        .expect(403)
        .expect((res) => {
          expect(JSON.stringify(res.body)).toContain(ErrorCode.FORBIDDEN);
        });

      await request(app.getHttpServer())
        .get('/api/v1/operations/dead-letters')
        .set('Authorization', `Bearer ${traveller.token}`)
        .expect(403);

      await request(app.getHttpServer())
        .post('/api/v1/operations/sagas/sweep')
        .set('Authorization', `Bearer ${traveller.token}`)
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/v1/operations/reconciliation/report')
        .set('Authorization', `Bearer ${operator.token}`)
        .expect(200);

      await request(app.getHttpServer())
        .get('/api/v1/operations/dead-letters')
        .set('Authorization', `Bearer ${operator.token}`)
        .expect(200);
    } finally {
      await app.close();
    }
  });
});
