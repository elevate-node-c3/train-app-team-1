import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { EntityManager, Repository } from 'typeorm';
import type {
  BookingConfirmedTicketV1,
  NotificationInboxItem,
  TripDelayedPayloadV1,
} from '@app/contracts';
import { entityManagerOf } from '@app/common/persistence/typeorm-unit-of-work.js';
import type { TransactionContext } from '@app/common/persistence/unit-of-work.port.js';

import {
  DeliveryFailureEntity,
  type DeliveryChannel,
} from './entities/delivery-failure.entity.js';
import { DevicePushTokenEntity } from './entities/device-push-token.entity.js';
import { NotificationInboxEntity } from './entities/notification-inbox.entity.js';
import { PushDeliveryEntity } from './entities/push-delivery.entity.js';
import { TripReminderEntity } from './entities/trip-reminder.entity.js';

/** BR-53 asks for both leads; each leg and lead gets its own row. */
const REMINDER_LEAD_HOURS = [24, 2] as const;

export interface ReminderPassenger {
  ticketId: string;
  passengerRef: string | null;
  passengerName: string | null;
  coachNumber: number | null;
  seatNumber: string | null;
}

export interface ReminderDispatchSnapshot {
  id: string;
  bookingReference: string;
  bookingCode: string | null;
  tripId: string;
  accountId: string;
  boardingStationId: string;
  destinationStationId: string;
  trainNumber: number | null;
  scheduledDepartureAt: Date;
  effectiveDepartureAt: Date;
  remindAt: Date;
  leadHours: 24 | 2;
  attempts: number;
  originNameEn: string | null;
  originNameAr: string | null;
  destinationNameEn: string | null;
  destinationNameAr: string | null;
  passengers: ReminderPassenger[];
}

@Injectable()
export class NotificationInboxRepository {
  constructor(
    @InjectRepository(NotificationInboxEntity)
    private readonly inbox: Repository<NotificationInboxEntity>,
    @InjectRepository(PushDeliveryEntity)
    private readonly pushes: Repository<PushDeliveryEntity>,
    @InjectRepository(TripReminderEntity)
    private readonly reminders: Repository<TripReminderEntity>,
    @InjectRepository(DevicePushTokenEntity)
    private readonly tokens: Repository<DevicePushTokenEntity>,
    @InjectRepository(DeliveryFailureEntity)
    private readonly failures: Repository<DeliveryFailureEntity>,
  ) {}

  async recordInboxEntry(
    ctx: TransactionContext,
    input: {
      accountId: string;
      dedupKey: string;
      kind: string;
      titleEn: string;
      titleAr: string;
      bodyEn: string;
      bodyAr: string;
      metadata: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const rows = unwrap<{ id: string }>(
      await entityManagerOf(ctx).query(
        `INSERT INTO notification_inbox (
           id, account_id, dedup_key, kind, title_en, title_ar, body_en, body_ar, metadata
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (dedup_key) DO NOTHING
         RETURNING id`,
        [
          randomUUID(),
          input.accountId,
          input.dedupKey,
          input.kind,
          input.titleEn,
          input.titleAr,
          input.bodyEn,
          input.bodyAr,
          JSON.stringify(input.metadata),
        ],
      ),
    );
    return rows.length > 0;
  }

  async recordPushDelivery(
    ctx: TransactionContext,
    input: {
      accountId: string;
      dedupKey: string;
      kind: string;
      language: string;
      title: string;
      body: string;
      data: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const rows = unwrap<{ id: string }>(
      await entityManagerOf(ctx).query(
        `INSERT INTO push_delivery (
           id, account_id, dedup_key, kind, language, title, body, data
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (dedup_key) DO NOTHING
         RETURNING id`,
        [
          randomUUID(),
          input.accountId,
          input.dedupKey,
          input.kind,
          input.language,
          input.title,
          input.body,
          JSON.stringify(input.data),
        ],
      ),
    );
    return rows.length > 0;
  }

  /**
   * Re-registering a token moves it to this account, so a phone that signed
   * out of one account and into another stops receiving the first account's
   * pushes with no cleanup pass.
   */
  async registerPushToken(token: string, accountId: string): Promise<void> {
    await this.tokens.query(
      `INSERT INTO device_push_token (token, account_id)
       VALUES ($1, $2)
       ON CONFLICT (token) DO UPDATE
         SET account_id = EXCLUDED.account_id, updated_at = now()`,
      [token, accountId],
    );
  }

  /** Scoped to the account, so one device cannot unregister another's token. */
  async removePushToken(token: string, accountId: string): Promise<void> {
    await this.tokens.query(
      'DELETE FROM device_push_token WHERE token = $1 AND account_id = $2',
      [token, accountId],
    );
  }

  /** Unconditional: the provider says this token is dead for anyone. */
  async removeRejectedPushToken(
    token: string,
    ctx?: TransactionContext,
  ): Promise<void> {
    await this.tokensManager(ctx).query(
      'DELETE FROM device_push_token WHERE token = $1',
      [token],
    );
  }

  async pushTokensFor(
    accountId: string,
    ctx?: TransactionContext,
  ): Promise<string[]> {
    const rows = unwrap<{ token: string }>(
      await this.tokensManager(ctx).query(
        'SELECT token FROM device_push_token WHERE account_id = $1',
        [accountId],
      ),
    );
    return rows.map((row) => row.token);
  }

  /**
   * Records a channel that failed, for an operator to see alongside the dead
   * letters (PLAT-4). Deliberately outside any caller transaction: the write
   * that failed is being rolled back, and this record must survive it.
   */
  async recordDeliveryFailure(input: {
    dedupKey: string;
    accountId: string;
    channel: DeliveryChannel;
    kind: string;
    errorMessage: string;
  }): Promise<void> {
    await this.failures.query(
      `INSERT INTO notification_delivery_failure
         (id, dedup_key, account_id, channel, kind, error_message)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (dedup_key, channel) DO UPDATE
         SET attempts = notification_delivery_failure.attempts + 1,
             error_message = EXCLUDED.error_message,
             last_failed_at = now()`,
      [
        randomUUID(),
        input.dedupKey,
        input.accountId,
        input.channel,
        input.kind,
        input.errorMessage.slice(0, 1000),
      ],
    );
  }

  /** Newest first; PLAT-4 surfaces these next to the dead letters. */
  async listDeliveryFailures(limit = 50): Promise<DeliveryFailureEntity[]> {
    return this.failures.find({
      order: { lastFailedAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 200),
    });
  }

  /**
   * Clears the record once the channel finally succeeded, so the operator view
   * shows what is still broken rather than everything that ever broke.
   */
  async clearDeliveryFailures(dedupKey: string): Promise<void> {
    await this.failures.query(
      'DELETE FROM notification_delivery_failure WHERE dedup_key = $1',
      [dedupKey],
    );
  }

  async hasInboxDedupKey(dedupKey: string): Promise<boolean> {
    const row = await this.inbox.findOne({
      where: { dedupKey },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * The page only. The unread count is `UnreadCountService`'s, so a page read
   * does not also count rows: it is the same number the badge already cached.
   */
  async listInbox(input: {
    accountId: string;
    limit: number;
    cursor?: string;
    language?: string;
  }): Promise<{
    items: NotificationInboxItem[];
    nextCursor: string;
  }> {
    const limit = Math.min(Math.max(input.limit || 20, 1), 100);
    const decoded = decodeCursor(input.cursor);
    const rows = await this.inbox.query(
      `SELECT id, kind, title_en, title_ar, body_en, body_ar, metadata, read_at, created_at
         FROM notification_inbox
        WHERE account_id = $1
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC
        LIMIT $4`,
      [
        input.accountId,
        decoded?.createdAt ?? null,
        decoded?.id ?? null,
        limit + 1,
      ],
    );
    const typed = rows as Array<{
      id: string;
      kind: string;
      title_en: string;
      title_ar: string;
      body_en: string;
      body_ar: string;
      metadata: Record<string, unknown>;
      read_at: Date | null;
      created_at: Date;
    }>;

    const hasMore = typed.length > limit;
    const page = hasMore ? typed.slice(0, limit) : typed;
    const lang = input.language === 'ar' ? 'ar' : 'en';

    const items: NotificationInboxItem[] = page.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: lang === 'ar' ? row.title_ar : row.title_en,
      body: lang === 'ar' ? row.body_ar : row.body_en,
      metadataJson: JSON.stringify(row.metadata ?? {}),
      read: row.read_at !== null,
      readAt: row.read_at ? new Date(row.read_at).toISOString() : '',
      createdAt: new Date(row.created_at).toISOString(),
    }));

    const last = page.at(-1);
    const nextCursor =
      hasMore && last ? encodeCursor(new Date(last.created_at), last.id) : '';

    return { items, nextCursor };
  }

  async getUnreadCount(accountId: string): Promise<number> {
    const rows = (await this.inbox.query(
      `SELECT COUNT(*)::int AS cnt FROM notification_inbox WHERE account_id = $1 AND read_at IS NULL`,
      [accountId],
    )) as Array<{ cnt: number }>;
    return Number(rows[0]?.cnt ?? 0);
  }

  /**
   * Null when the entry is not this account's, so the caller answers not-found
   * for another account's notification (BR-09). COALESCE keeps a repeat call
   * from moving the timestamp.
   */
  async markRead(
    accountId: string,
    notificationId: string,
  ): Promise<{ notificationId: string; readAt: string } | null> {
    const updated = unwrap<{ id: string; read_at: Date }>(
      await this.inbox.query(
        `UPDATE notification_inbox
            SET read_at = COALESCE(read_at, now())
          WHERE id = $1 AND account_id = $2
         RETURNING id, read_at`,
        [notificationId, accountId],
      ),
    );
    if (updated.length === 0) return null;
    return {
      notificationId: updated[0].id,
      readAt: new Date(updated[0].read_at).toISOString(),
    };
  }

  /**
   * Only the entries that existed when the request was made, so a notification
   * arriving in the same instant stays unread. Returns how many it marked, so
   * the caller can skip invalidating a cache nothing changed.
   */
  async markAllRead(accountId: string, asOf: Date): Promise<number> {
    const updated = unwrap<{ id: string }>(
      await this.inbox.query(
        `UPDATE notification_inbox
            SET read_at = now()
          WHERE account_id = $1 AND read_at IS NULL AND created_at <= $2
         RETURNING id`,
        [accountId, asOf],
      ),
    );
    return updated.length;
  }

  /**
   * One row per booking leg and lead. Ticket details stay separate so a
   * cancellation can remove one traveller without dropping the others.
   */
  async seedRemindersForBooking(
    bookingReference: string,
    accountId: string,
    tickets: readonly BookingConfirmedTicketV1[],
    bookingCode?: string,
    issuedAt = new Date(),
  ): Promise<void> {
    const legs = new Map<string, BookingConfirmedTicketV1[]>();
    for (const ticket of tickets) {
      const key = [
        ticket.tripId,
        ticket.boarding.stationId,
        ticket.alighting.stationId,
      ].join(':');
      const leg = legs.get(key) ?? [];
      leg.push(ticket);
      legs.set(key, leg);
    }

    for (const leg of legs.values()) {
      const first = leg[0];
      const scheduledDeparture = new Date(first.boarding.at.iso);
      if (!Number.isFinite(scheduledDeparture.getTime())) {
        throw new Error(
          `Invalid boarding instant for ticket ${first.ticketId}`,
        );
      }
      for (const leadHours of REMINDER_LEAD_HOURS) {
        const remindAt = new Date(
          scheduledDeparture.getTime() - leadHours * 3_600_000,
        );
        if (remindAt <= issuedAt) continue;

        const inserted = unwrap<{ id: string }>(
          await this.reminders.query(
            `INSERT INTO trip_reminder (
             id, booking_reference, ticket_id, trip_id, account_id,
             boarding_station_id, destination_station_id, train_number,
             scheduled_departure_at, effective_departure_at,
             boarding_delay_minutes, remind_at, status, lead_hours,
             booking_code, origin_name_en, origin_name_ar,
             destination_name_en, destination_name_ar,
             departure_local_date, departure_local_time
           )
           SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $9, 0,
                  $10, 'scheduled', $11, $12, $13, $14, $15, $16, $17, $18
            WHERE NOT EXISTS (
              SELECT 1 FROM trip_reminder_leg_cancellation
               WHERE booking_reference = $2 AND trip_id = $4
            )
           ON CONFLICT (
             booking_reference, trip_id, boarding_station_id,
             destination_station_id, lead_hours
           ) DO UPDATE SET updated_at = trip_reminder.updated_at
           RETURNING id`,
            [
              randomUUID(),
              bookingReference,
              first.ticketId,
              first.tripId,
              accountId,
              first.boarding.stationId,
              first.alighting.stationId,
              first.trainNumber,
              scheduledDeparture,
              remindAt,
              leadHours,
              bookingCode ?? null,
              first.boarding.name.en,
              first.boarding.name.ar,
              first.alighting.name.en,
              first.alighting.name.ar,
              first.boarding.at.localDate,
              first.boarding.at.localTime,
            ],
          ),
        );
        const reminderId = inserted[0]?.id;
        if (!reminderId) continue;

        for (const ticket of leg) {
          await this.reminders.query(
            `INSERT INTO trip_reminder_ticket (
               reminder_id, ticket_id, passenger_ref, passenger_name,
               coach_number, seat_number
             )
             SELECT $1, $2, $3, $4, $5, $6
              WHERE NOT EXISTS (
                SELECT 1 FROM trip_reminder_ticket_cancellation
                 WHERE booking_reference = $7
                   AND trip_id = $8
                   AND ticket_id = $2
              )
                AND NOT EXISTS (
                SELECT 1 FROM trip_reminder_leg_cancellation
                 WHERE booking_reference = $7 AND trip_id = $8
              )
             ON CONFLICT (reminder_id, ticket_id) DO UPDATE
               SET passenger_ref = COALESCE(
                     trip_reminder_ticket.passenger_ref, EXCLUDED.passenger_ref
                   ),
                   passenger_name = COALESCE(
                     trip_reminder_ticket.passenger_name, EXCLUDED.passenger_name
                   ),
                   coach_number = COALESCE(
                     trip_reminder_ticket.coach_number, EXCLUDED.coach_number
                   ),
                   seat_number = COALESCE(
                     trip_reminder_ticket.seat_number, EXCLUDED.seat_number
                   )
               WHERE trip_reminder_ticket.status = 'active'`,
            [
              reminderId,
              ticket.ticketId,
              ticket.passengerRef,
              ticket.passengerName,
              ticket.coachNumber,
              ticket.seatNumber,
              bookingReference,
              ticket.tripId,
            ],
          );
        }
      }
    }
  }

  /** A lease plus SKIP LOCKED lets any instance claim a due leg only once. */
  async claimDueReminders(
    now: Date,
    limit: number,
    leaseMinutes = 2,
  ): Promise<Array<{ id: string; attempts: number }>> {
    return unwrap<{ id: string; attempts: number }>(
      await this.reminders.query(
        `WITH departed AS (
           UPDATE trip_reminder
              SET status = 'dropped',
                  drop_reason = 'boarding_departed',
                  lease_until = NULL,
                  updated_at = now()
            WHERE status = 'scheduled' AND effective_departure_at <= $1
         ), superseded AS (
           UPDATE trip_reminder reminder
              SET status = 'dropped',
                  drop_reason = 'superseded_by_2h',
                  lease_until = NULL,
                  updated_at = now()
            WHERE reminder.status = 'scheduled'
              AND reminder.lead_hours = 24
              AND reminder.remind_at <= $1
              AND reminder.effective_departure_at > $1
              AND EXISTS (
                SELECT 1
                  FROM trip_reminder two_hour
                 WHERE two_hour.booking_reference = reminder.booking_reference
                   AND two_hour.trip_id = reminder.trip_id
                   AND two_hour.boarding_station_id = reminder.boarding_station_id
                   AND two_hour.destination_station_id = reminder.destination_station_id
                   AND two_hour.lead_hours = 2
                   AND two_hour.status = 'scheduled'
                   AND two_hour.remind_at <= $1
                   AND two_hour.effective_departure_at > $1
              )
         ), due AS (
           SELECT reminder.id
             FROM trip_reminder reminder
            WHERE reminder.status = 'scheduled'
              AND reminder.remind_at <= $1
              AND (reminder.lease_until IS NULL OR reminder.lease_until <= $1)
              AND reminder.effective_departure_at > $1
              AND EXISTS (
                SELECT 1 FROM trip_reminder_ticket passenger
                 WHERE passenger.reminder_id = reminder.id
                   AND passenger.status = 'active'
              )
              AND NOT (
                reminder.lead_hours = 24
                AND EXISTS (
                  SELECT 1
                    FROM trip_reminder two_hour
                   WHERE two_hour.booking_reference = reminder.booking_reference
                     AND two_hour.trip_id = reminder.trip_id
                     AND two_hour.boarding_station_id = reminder.boarding_station_id
                     AND two_hour.destination_station_id = reminder.destination_station_id
                     AND two_hour.lead_hours = 2
                     AND two_hour.status = 'scheduled'
                     AND two_hour.remind_at <= $1
                     AND two_hour.effective_departure_at > $1
                )
              )
            ORDER BY reminder.remind_at, reminder.id
            LIMIT $2
            FOR UPDATE SKIP LOCKED
         )
         UPDATE trip_reminder reminder
            SET lease_until = $1::timestamptz + ($3 * interval '1 minute'),
                attempts = attempts + 1,
                updated_at = now()
           FROM due
          WHERE reminder.id = due.id
         RETURNING reminder.id, reminder.attempts`,
        [now, limit, leaseMinutes],
      ),
    );
  }

  async reminderForDispatch(
    id: string,
  ): Promise<ReminderDispatchSnapshot | null> {
    const rows = unwrap<ReminderDispatchSnapshot>(
      await this.reminders.query(
        `SELECT reminder.id,
                reminder.booking_reference AS "bookingReference",
                reminder.booking_code AS "bookingCode",
                reminder.trip_id AS "tripId",
                reminder.account_id AS "accountId",
                reminder.boarding_station_id AS "boardingStationId",
                reminder.destination_station_id AS "destinationStationId",
                reminder.train_number AS "trainNumber",
                reminder.scheduled_departure_at AS "scheduledDepartureAt",
                reminder.effective_departure_at AS "effectiveDepartureAt",
                reminder.remind_at AS "remindAt",
                reminder.lead_hours AS "leadHours",
                reminder.attempts,
                reminder.origin_name_en AS "originNameEn",
                reminder.origin_name_ar AS "originNameAr",
                reminder.destination_name_en AS "destinationNameEn",
                reminder.destination_name_ar AS "destinationNameAr",
                COALESCE(
                  json_agg(jsonb_build_object(
                    'ticketId', passenger.ticket_id,
                    'passengerRef', passenger.passenger_ref,
                    'passengerName', passenger.passenger_name,
                    'coachNumber', passenger.coach_number,
                    'seatNumber', passenger.seat_number
                  )) FILTER (WHERE passenger.ticket_id IS NOT NULL),
                  '[]'::json
                ) AS passengers
           FROM trip_reminder reminder
           LEFT JOIN trip_reminder_ticket passenger
             ON passenger.reminder_id = reminder.id
            AND passenger.status = 'active'
          WHERE reminder.id = $1
            AND reminder.status = 'scheduled'
          GROUP BY reminder.id`,
        [id],
      ),
    );
    return rows[0] ?? null;
  }

  /** Only after all durable channels have accepted the reminder. */
  async markReminderSent(id: string): Promise<void> {
    await this.reminders.query(
      `UPDATE trip_reminder
          SET status = 'sent', sent_at = now(), lease_until = NULL, updated_at = now()
        WHERE id = $1 AND status = 'scheduled'`,
      [id],
    );
  }

  /**
   * Terminal: this reminder has used up its attempts and will not be tried
   * again. Without it a reminder whose delivery kept failing leased itself
   * forever and was never recorded as failed anywhere.
   */
  async markReminderFailed(id: string): Promise<void> {
    await this.reminders.query(
      `UPDATE trip_reminder
          SET status = 'failed', lease_until = NULL, updated_at = now()
        WHERE id = $1 AND status = 'scheduled'`,
      [id],
    );
  }

  async dropReminder(id: string, reason: string): Promise<void> {
    await this.reminders.query(
      `UPDATE trip_reminder
          SET status = 'dropped', drop_reason = $2,
              lease_until = NULL, updated_at = now()
        WHERE id = $1 AND status = 'scheduled'`,
      [id, reason],
    );
  }

  async cancelRemindersForBooking(
    ctx: TransactionContext,
    bookingReference: string,
    tripId: string,
  ): Promise<void> {
    await entityManagerOf(ctx).query(
      `INSERT INTO trip_reminder_leg_cancellation (booking_reference, trip_id)
       VALUES ($1, $2)
       ON CONFLICT (booking_reference, trip_id) DO NOTHING`,
      [bookingReference, tripId],
    );
    await this.remindersManager(ctx).query(
      `UPDATE trip_reminder
          SET status = 'cancelled', lease_until = NULL, updated_at = now()
        WHERE booking_reference = $1 AND trip_id = $2 AND status = 'scheduled'`,
      [bookingReference, tripId],
    );
  }

  async cancelRemindersForTicket(
    bookingReference: string,
    tripId: string,
    ticketId: string,
  ): Promise<void> {
    await this.reminders.manager.query(
      `INSERT INTO trip_reminder_ticket_cancellation (
         booking_reference, trip_id, ticket_id
       )
       VALUES ($1, $2, $3)
       ON CONFLICT (booking_reference, trip_id, ticket_id) DO NOTHING`,
      [bookingReference, tripId, ticketId],
    );
    await this.reminders.manager.query(
      `UPDATE trip_reminder_ticket passenger
          SET status = 'cancelled'
         FROM trip_reminder reminder
        WHERE passenger.reminder_id = reminder.id
          AND reminder.booking_reference = $1
          AND reminder.trip_id = $2
          AND passenger.ticket_id = $3
          AND passenger.status = 'active'`,
      [bookingReference, tripId, ticketId],
    );
    await this.reminders.query(
      `UPDATE trip_reminder reminder
          SET status = 'cancelled', lease_until = NULL, updated_at = now()
        WHERE reminder.booking_reference = $1
          AND reminder.trip_id = $2
          AND reminder.status = 'scheduled'
          AND NOT EXISTS (
            SELECT 1
              FROM trip_reminder_ticket passenger
             WHERE passenger.reminder_id = reminder.id
               AND passenger.status = 'active'
          )`,
      [bookingReference, tripId],
    );
  }

  async rescheduleRemindersForDelay(
    ctx: TransactionContext,
    payload: TripDelayedPayloadV1,
  ): Promise<number> {
    const em = this.remindersManager(ctx);
    let updated = 0;
    for (const stop of payload.affectedStops) {
      if (stop.departureDelayMinutes <= 0) continue;
      const rows = unwrap<{ id: string }>(
        await em.query(
          `UPDATE trip_reminder
              SET boarding_delay_minutes = GREATEST(boarding_delay_minutes, $3),
                  effective_departure_at = scheduled_departure_at + (GREATEST(boarding_delay_minutes, $3) * interval '1 minute'),
                  remind_at = (scheduled_departure_at + (GREATEST(boarding_delay_minutes, $3) * interval '1 minute')) - (lead_hours * interval '1 hour'),
                  updated_at = now()
            WHERE trip_id = $1
              AND boarding_station_id = $2
              AND status = 'scheduled'
           RETURNING id`,
          [payload.tripId, stop.stationId, stop.departureDelayMinutes],
        ),
      );
      updated += rows.length;
    }
    return updated;
  }

  async markTripCancelled(
    tripId: string,
    cancellationId?: string,
    cancelledAt?: string,
  ): Promise<void> {
    await this.reminders.manager.query(
      `INSERT INTO cancelled_trip (trip_id, cancellation_id, cancelled_at)
       VALUES ($1, $2, COALESCE($3::timestamptz, now()))
       ON CONFLICT (trip_id) DO NOTHING`,
      [tripId, cancellationId ?? null, cancelledAt ?? null],
    );
  }

  async hasCancelledTrip(tripIds: readonly string[]): Promise<boolean> {
    const unique = [...new Set(tripIds.filter((id) => id.length > 0))];
    if (unique.length === 0) return false;
    const rows = unwrap<{ trip_id: string }>(
      await this.reminders.manager.query(
        `SELECT trip_id
           FROM cancelled_trip
          WHERE trip_id = ANY($1::text[])
          LIMIT 1`,
        [unique],
      ),
    );
    return rows.length > 0;
  }

  private remindersManager(ctx?: TransactionContext): EntityManager {
    return ctx ? entityManagerOf(ctx) : this.reminders.manager;
  }

  private tokensManager(ctx?: TransactionContext): EntityManager {
    return ctx ? entityManagerOf(ctx) : this.tokens.manager;
  }
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
}

function decodeCursor(cursor?: string): { createdAt: Date; id: string } | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const [iso, id] = raw.split('|');
    if (!iso || !id) return null;
    const createdAt = new Date(iso);
    if (!Number.isFinite(createdAt.getTime())) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

function unwrap<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}
