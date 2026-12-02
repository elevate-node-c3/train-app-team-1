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

/** BR-53 asks for both leads; each gets its own row per ticket. */
const REMINDER_LEAD_HOURS = [24, 2] as const;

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
      [input.accountId, decoded?.createdAt ?? null, decoded?.id ?? null, limit + 1],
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
   * One row per ticket per lead (BR-53 asks for 24 h and 2 h). The copy is
   * denormalised from the event, so sending a reminder later needs no call to
   * catalog or booking, and the station names are kept in both languages
   * because the inbox entry renders in the reader's language.
   */
  async seedRemindersForBooking(
    bookingReference: string,
    accountId: string,
    tickets: readonly BookingConfirmedTicketV1[],
    bookingCode?: string,
  ): Promise<void> {
    for (const ticket of tickets) {
      const scheduledDeparture = new Date(ticket.boarding.at.iso);

      for (const leadHours of REMINDER_LEAD_HOURS) {
        const remindAt = new Date(
          scheduledDeparture.getTime() - leadHours * 3_600_000,
        );
        await this.reminders.query(
          `INSERT INTO trip_reminder (
             id, booking_reference, ticket_id, trip_id, account_id,
             boarding_station_id, scheduled_departure_at, effective_departure_at,
             boarding_delay_minutes, remind_at, status, lead_hours,
             booking_code, origin_name_en, origin_name_ar,
             destination_name_en, destination_name_ar,
             departure_local_date, departure_local_time
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0, $8, 'scheduled', $9,
                   $10, $11, $12, $13, $14, $15, $16)
           ON CONFLICT (ticket_id, lead_hours) DO NOTHING`,
          [
            randomUUID(),
            bookingReference,
            ticket.ticketId,
            ticket.tripId,
            accountId,
            ticket.boarding.stationId,
            scheduledDeparture,
            remindAt,
            leadHours,
            bookingCode ?? null,
            ticket.boarding.name.en,
            ticket.boarding.name.ar,
            ticket.alighting.name.en,
            ticket.alighting.name.ar,
            ticket.boarding.at.localDate,
            ticket.boarding.at.localTime,
          ],
        );
      }
    }
  }

  /**
   * Claims due reminders by leasing them, not by marking them sent: a process
   * that dies between the claim and the delivery would otherwise lose the
   * reminder for good. Pushing `remind_at` out means a lost attempt simply
   * comes due again, and the inbox `dedup_key` keeps the retry from producing
   * a second entry. SKIP LOCKED keeps two instances off the same row.
   */
  async claimDueReminders(
    now: Date,
    limit: number,
    leaseMinutes = 2,
  ): Promise<TripReminderEntity[]> {
    return unwrap<TripReminderEntity>(
      await this.reminders.query(
        `UPDATE trip_reminder
            SET remind_at = $3::timestamptz + ($4 * interval '1 minute'),
                attempts = attempts + 1,
                updated_at = now()
          WHERE id IN (
            SELECT id FROM trip_reminder
             WHERE status = 'scheduled' AND remind_at <= $1
             ORDER BY remind_at
             LIMIT $2
             FOR UPDATE SKIP LOCKED
          )
         RETURNING id, booking_reference AS "bookingReference",
                   ticket_id AS "ticketId", trip_id AS "tripId",
                   account_id AS "accountId", lead_hours AS "leadHours",
                   attempts,
                   booking_code AS "bookingCode",
                   origin_name_en AS "originNameEn",
                   origin_name_ar AS "originNameAr",
                   destination_name_en AS "destinationNameEn",
                   destination_name_ar AS "destinationNameAr",
                   departure_local_date AS "departureLocalDate",
                   departure_local_time AS "departureLocalTime"`,
        [now, limit, now, leaseMinutes],
      ),
    );
  }

  /** Only after every channel for this reminder has been written. */
  async markReminderSent(id: string): Promise<void> {
    await this.reminders.query(
      `UPDATE trip_reminder
          SET status = 'sent', sent_at = now(), updated_at = now()
        WHERE id = $1`,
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
          SET status = 'failed', updated_at = now()
        WHERE id = $1`,
      [id],
    );
  }

  async cancelRemindersForBooking(
    ctx: TransactionContext,
    bookingReference: string,
    tripId: string,
  ): Promise<void> {
    await this.remindersManager(ctx).query(
      `UPDATE trip_reminder
          SET status = 'cancelled', updated_at = now()
        WHERE booking_reference = $1 AND trip_id = $2 AND status = 'scheduled'`,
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

function decodeCursor(
  cursor?: string,
): { createdAt: Date; id: string } | null {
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

