import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DataSourceInitializer } from '@app/common/persistence/data-source-initializer.js';
import { TypeOrmUnitOfWork } from '@app/common/persistence/typeorm-unit-of-work.js';

import { migrations as notificationMigrations } from '../../apps/notification/src/database/migrations/index.js';
import { DeliveryFailureEntity } from '../../apps/notification/src/modules/trip-notifications/entities/delivery-failure.entity.js';
import { DevicePushTokenEntity } from '../../apps/notification/src/modules/trip-notifications/entities/device-push-token.entity.js';
import { NotificationInboxEntity } from '../../apps/notification/src/modules/trip-notifications/entities/notification-inbox.entity.js';
import { PushDeliveryEntity } from '../../apps/notification/src/modules/trip-notifications/entities/push-delivery.entity.js';
import { TripReminderEntity } from '../../apps/notification/src/modules/trip-notifications/entities/trip-reminder.entity.js';
import { NotificationInboxRepository } from '../../apps/notification/src/modules/trip-notifications/notification-inbox.repository.js';
import { NOTIFICATION_KINDS } from '../../apps/notification/src/modules/trip-notifications/notification-kinds.js';
import { truncateBounded } from './support/truncate.js';

const NOTIFICATION_DATABASE_URL =
  process.env.NOTIFICATION_TEST_DATABASE_URL ??
  `postgres://notification:${process.env.NOTIFICATION_DB_PASSWORD ?? 'notification_dev'}@127.0.0.1:${
    process.env.POSTGRES_HOST_PORT ?? '15432'
  }/notification`;

let ds: DataSource;
let repository: NotificationInboxRepository;
let unitOfWork: TypeOrmUnitOfWork;

const ACCOUNT = randomUUID();
const OTHER_ACCOUNT = randomUUID();

/** Inserts through the repository's own statement, in a real transaction. */
async function addEntry(accountId: string, suffix: string): Promise<void> {
  await unitOfWork.withTransaction((ctx) =>
    repository.recordInboxEntry(ctx, {
      accountId,
      dedupKey: `page_test:${suffix}`,
      kind: 'TRIP_DELAYED',
      titleEn: `Title ${suffix}`,
      titleAr: `عنوان ${suffix}`,
      bodyEn: `Body ${suffix}`,
      bodyAr: `نص ${suffix}`,
      metadata: { suffix },
    }),
  );
}

describe('notification inbox (real Postgres)', () => {
  beforeAll(async () => {
    ds = new DataSource({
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
    await ds.initialize();
    // Every TA-113 migration applies on top of TA-112's, in order.
    await ds.runMigrations();

    unitOfWork = new TypeOrmUnitOfWork(new DataSourceInitializer(ds));
    repository = new NotificationInboxRepository(
      ds.getRepository(NotificationInboxEntity),
      ds.getRepository(PushDeliveryEntity),
      ds.getRepository(TripReminderEntity),
      ds.getRepository(DevicePushTokenEntity),
      ds.getRepository(DeliveryFailureEntity),
    );
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  beforeEach(async () => {
    await truncateBounded(
      ds,
      'notification',
      'TRUNCATE TABLE trip_reminder_ticket, notification_inbox, push_delivery, trip_reminder, device_push_token, notification_delivery_failure',
    );
  });

  it('walks every page without repeating or skipping while entries arrive', async () => {
    // 10 entries exist before the walk starts.
    for (let i = 0; i < 10; i += 1) await addEntry(ACCOUNT, `before-${i}`);

    const seen: string[] = [];
    const timestamps: string[] = [];
    let cursor: string | undefined;
    let newArrivals = 0;

    for (let page = 0; page < 10; page += 1) {
      const result = await repository.listInbox({
        accountId: ACCOUNT,
        limit: 3,
        cursor,
        language: 'en',
      });

      for (const item of result.items) {
        seen.push(item.id);
        timestamps.push(item.createdAt);
      }

      // A notification arrives between two pages, every time.
      if (newArrivals < 5) {
        await addEntry(ACCOUNT, `during-${newArrivals}`);
        newArrivals += 1;
      }

      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    // Nothing repeated: the cursor pins a position, it does not count rows.
    expect(new Set(seen).size).toBe(seen.length);

    // Every entry that existed when the walk began was returned.
    const bodies = await ds.query(
      `SELECT body_en FROM notification_inbox
        WHERE account_id = $1 AND dedup_key LIKE 'page_test:before-%'`,
      [ACCOUNT],
    );
    expect(bodies).toHaveLength(10);
    expect(seen.length).toBeGreaterThanOrEqual(10);

    // Newest first, throughout.
    const sorted = [...timestamps].sort().reverse();
    expect(timestamps).toEqual(sorted);
  });

  it('keeps one account out of another account inbox', async () => {
    await addEntry(ACCOUNT, 'mine');
    await addEntry(OTHER_ACCOUNT, 'theirs');

    const mine = await repository.listInbox({
      accountId: ACCOUNT,
      limit: 10,
      language: 'en',
    });

    expect(mine.items).toHaveLength(1);
    expect(mine.items[0].body).toBe('Body mine');
    expect(await repository.getUnreadCount(ACCOUNT)).toBe(1);

    // Another account's entry cannot be marked by this one.
    const theirs = await ds.query(
      `SELECT id FROM notification_inbox WHERE account_id = $1`,
      [OTHER_ACCOUNT],
    );
    expect(await repository.markRead(ACCOUNT, theirs[0].id)).toBeNull();
  });

  it('marks only what existed when mark-all was asked', async () => {
    await addEntry(ACCOUNT, 'old-1');
    await addEntry(ACCOUNT, 'old-2');

    const asOf = new Date();
    // Arrives after the cut-off.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await addEntry(ACCOUNT, 'new-1');

    const marked = await repository.markAllRead(ACCOUNT, asOf);

    expect(marked).toBe(2);
    expect(await repository.getUnreadCount(ACCOUNT)).toBe(1);
  });

  it('refuses to store a verification code as an inbox kind', async () => {
    await expect(
      ds.query(
        `INSERT INTO notification_inbox
           (id, account_id, dedup_key, kind, title_en, title_ar, body_en, body_ar, metadata)
         VALUES ($1, $2, 'code:1', 'VERIFICATION_CODE', 't', 't', 'b', 'b', '{}'::jsonb)`,
        [randomUUID(), ACCOUNT],
      ),
    ).rejects.toThrow(/chk_notification_inbox_kind/);
  });

  it('accepts every kind the code can write', async () => {
    for (const [index, kind] of NOTIFICATION_KINDS.entries()) {
      await expect(
        ds.query(
          `INSERT INTO notification_inbox
             (id, account_id, dedup_key, kind, title_en, title_ar, body_en, body_ar, metadata)
           VALUES ($1, $2, $3, $4, 't', 't', 'b', 'b', '{}'::jsonb)`,
          [randomUUID(), ACCOUNT, `kind:${index}`, kind],
        ),
      ).resolves.toBeDefined();
    }
  });

  it('gives a booking leg one reminder row per lead and rejects a duplicate lead', async () => {
    const ticketId = randomUUID();
    const bookingReference = randomUUID();
    const tripId = randomUUID();
    const boardingStationId = randomUUID();
    const destinationStationId = randomUUID();
    const insert = (leadHours: number) =>
      ds.query(
        `INSERT INTO trip_reminder (
           id, booking_reference, ticket_id, trip_id, account_id,
           boarding_station_id, destination_station_id,
           scheduled_departure_at, effective_departure_at,
           boarding_delay_minutes, remind_at, status, lead_hours
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now(), 0, now(), 'scheduled', $8)`,
        [
          randomUUID(),
          bookingReference,
          ticketId,
          tripId,
          ACCOUNT,
          boardingStationId,
          destinationStationId,
          leadHours,
        ],
      );

    await expect(insert(24)).resolves.toBeDefined();
    await expect(insert(2)).resolves.toBeDefined();
    // The same booking leg and lead is the duplicate the unique guard rejects.
    await expect(insert(24)).rejects.toThrow(
      /uq_trip_reminder_leg_lead/,
    );
    // 48 is not a lead TA-113 sends.
    await expect(insert(48)).rejects.toThrow(/chk_trip_reminder_lead_hours/);
  });

  it('claims a due reminder once and counts the attempt', async () => {
    const reminderId = randomUUID();
    const ticketId = randomUUID();
    await ds.query(
      `INSERT INTO trip_reminder (
         id, booking_reference, ticket_id, trip_id, account_id,
         boarding_station_id, destination_station_id,
         scheduled_departure_at, effective_departure_at,
         boarding_delay_minutes, remind_at, status, lead_hours
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               now() + interval '1 day', now() + interval '1 day',
               0, now() - interval '1 minute', 'scheduled', 24)`,
      [
        reminderId,
        randomUUID(),
        ticketId,
        randomUUID(),
        ACCOUNT,
        randomUUID(),
        randomUUID(),
      ],
    );
    await ds.query(
      `INSERT INTO trip_reminder_ticket (reminder_id, ticket_id, passenger_name, coach_number, seat_number)
       VALUES ($1, $2, 'Mina', 5, '44')`,
      [reminderId, ticketId],
    );

    const first = await repository.claimDueReminders(new Date(), 10);
    expect(first).toHaveLength(1);
    expect(Number(first[0].attempts)).toBe(1);

    // Leased forward, so a second poll in the same minute finds nothing.
    const second = await repository.claimDueReminders(new Date(), 10);
    expect(second).toHaveLength(0);

    await repository.markReminderFailed(first[0].id);
    const status = await ds.query(
      'SELECT status FROM trip_reminder WHERE id = $1',
      [first[0].id],
    );
    expect(status[0].status).toBe('failed');
  });

  it('records a channel failure once and counts repeats', async () => {
    const failure = {
      dedupKey: 'ticket_cancelled:ticket-1',
      accountId: ACCOUNT,
      channel: 'email' as const,
      kind: 'TICKET_CANCELLED',
      errorMessage: 'SMTP unavailable',
    };

    await repository.recordDeliveryFailure(failure);
    await repository.recordDeliveryFailure({
      ...failure,
      errorMessage: 'SMTP still unavailable',
    });

    const rows = await repository.listDeliveryFailures();
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBe(2);
    expect(rows[0].errorMessage).toBe('SMTP still unavailable');
    expect(rows[0].channel).toBe('email');

    // A different channel for the same event is its own row.
    await repository.recordDeliveryFailure({ ...failure, channel: 'push' });
    expect(await repository.listDeliveryFailures()).toHaveLength(2);

    // Success clears the event's failures so the operator view shows what is
    // still broken.
    await repository.clearDeliveryFailures(failure.dedupKey);
    expect(await repository.listDeliveryFailures()).toHaveLength(0);
  });

  it('moves a push token between accounts instead of duplicating it', async () => {
    await repository.registerPushToken('device-1', ACCOUNT);
    expect(await repository.pushTokensFor(ACCOUNT)).toEqual(['device-1']);

    await repository.registerPushToken('device-1', OTHER_ACCOUNT);

    expect(await repository.pushTokensFor(ACCOUNT)).toEqual([]);
    expect(await repository.pushTokensFor(OTHER_ACCOUNT)).toEqual(['device-1']);
  });
});
