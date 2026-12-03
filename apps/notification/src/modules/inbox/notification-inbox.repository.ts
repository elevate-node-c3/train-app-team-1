import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { CacheAsideService } from '@app/common/cache/cache-aside.service.js';
import { AccountContactEntity } from './entities/account-contact.entity.js';
import { NotificationDeviceEntity } from './entities/notification-device.entity.js';
import { NotificationEntity } from './entities/notification.entity.js';
import type {
  InboxEntry,
  ListInboxResponse,
} from '@app/contracts';
import {
  renderNotificationMessage,
  type NotificationMessageCode,
} from './message-catalog.js';
import type { TravellerNotificationPayloadV1 } from '@app/contracts';
import {
  NotificationInputError,
  NotificationNotFoundError,
} from './notification-errors.js';

const MAX_PAGE_SIZE = 100;
const MAX_DELIVERY_ATTEMPTS = 4;

@Injectable()
export class NotificationInboxRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cache: CacheAsideService,
  ) {}

  async upsertAccount(
    accountId: string,
    email: string,
    language: 'ar' | 'en',
  ): Promise<void> {
    await this.dataSource
      .getRepository(AccountContactEntity)
      .createQueryBuilder()
      .insert()
      .into(AccountContactEntity)
      .values({ accountId, email, language, updatedAt: new Date() })
      .orUpdate(['email', 'language', 'updatedAt'], ['accountId'])
      .execute();
  }

  async updateAccountEmail(accountId: string, email: string): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO notification_account (account_id, email, language, updated_at)
       VALUES ($1, $2, 'ar', now())
       ON CONFLICT (account_id) DO UPDATE
         SET email = EXCLUDED.email,
             updated_at = now()`,
      [accountId, email],
    );
  }

  async createInboxEntry(input: {
    eventId: string;
    accountId: string;
    messageCode: NotificationMessageCode;
    parameters: TravellerNotificationPayloadV1;
    occurredAt: Date;
  }): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const inserted = (await manager.query(
        `INSERT INTO notification
           (id, event_id, account_id, message_code, parameters, occurred_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (event_id, account_id) DO NOTHING
         RETURNING id`,
        [
          randomUUID(),
          input.eventId,
          input.accountId,
          input.messageCode,
          JSON.stringify(input.parameters),
          input.occurredAt,
        ],
      )) as { id: string }[];

      if (inserted.length === 0) return false;
      await manager.query(
        `UPDATE notification_account
            SET unread_version = unread_version + 1,
                updated_at = now()
          WHERE account_id = $1`,
        [input.accountId],
      );
      return true;
    });
  }

  async list(
    accountId: string,
    cursor: string,
    limit: number,
    language: 'ar' | 'en',
  ): Promise<ListInboxResponse> {
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(limit) || 20));
    const decoded = cursor ? decodeCursor(cursor) : null;
    const query = this.dataSource
      .getRepository(NotificationEntity)
      .createQueryBuilder('entry')
      .where('entry.accountId = :accountId', { accountId });
    if (decoded) {
      query.andWhere(
        '(entry.occurredAt, entry.id) < (:occurredAt, :id)',
        decoded,
      );
    }
    const rows = await query
      .orderBy('entry.occurredAt', 'DESC')
      .addOrderBy('entry.id', 'DESC')
      .take(pageSize + 1)
      .getMany();
    const hasMore = rows.length > pageSize;
    const page = rows.slice(0, pageSize);
    const entries = page.map((row) => toInboxEntry(row, language));
    return {
      entries,
      nextCursor:
        hasMore && page.length > 0
          ? encodeCursor(page[page.length - 1]!)
          : '',
    };
  }

  async unreadCount(accountId: string): Promise<number> {
    const account = await this.dataSource
      .getRepository(AccountContactEntity)
      .findOne({
        select: { accountId: true, unreadVersion: true },
        where: { accountId },
      });
    if (!account) throw new NotificationNotFoundError();

    const key = `notification:unread:v1:${accountId}:${account.unreadVersion}`;
    return this.cache.getOrRebuild(
      key,
      'notification-unread',
      () => this.countUnreadFromDatabase(accountId),
      45 + Math.floor(Math.random() * 31),
      { isValid: isNonNegativeInteger },
    );
  }

  async markRead(accountId: string, notificationId: string): Promise<number> {
    const changed = await this.dataSource.transaction(async (manager) => {
      const result = await manager
        .getRepository(NotificationEntity)
        .createQueryBuilder()
        .update()
        .set({ readAt: () => 'now()' })
        .where('id = :notificationId', { notificationId })
        .andWhere('account_id = :accountId', { accountId })
        .andWhere('read_at IS NULL')
        .execute();
      if (result.affected) {
        await manager.query(
          `UPDATE notification_account
              SET unread_version = unread_version + 1,
                  updated_at = now()
            WHERE account_id = $1`,
          [accountId],
        );
      }
      return result.affected ?? 0;
    });

    if (changed === 0) {
      const owned = await this.dataSource
        .getRepository(NotificationEntity)
        .exists({ where: { id: notificationId, accountId } });
      if (!owned) throw new NotificationNotFoundError();
    }
    return this.unreadCount(accountId);
  }

  async markAllRead(accountId: string): Promise<number> {
    const changed = await this.dataSource.transaction(async (manager) => {
      const result = await manager
        .getRepository(NotificationEntity)
        .createQueryBuilder()
        .update()
        .set({ readAt: () => 'now()' })
        .where('account_id = :accountId', { accountId })
        .andWhere('read_at IS NULL')
        .andWhere('created_at <= now()')
        .execute();
      if (result.affected) {
        await manager.query(
          `UPDATE notification_account
              SET unread_version = unread_version + 1,
                  updated_at = now()
            WHERE account_id = $1`,
          [accountId],
        );
      }
      return result.affected ?? 0;
    });
    if (changed === 0 && !(await this.accountExists(accountId))) {
      throw new NotificationNotFoundError();
    }
    return this.countUnreadFromDatabase(accountId);
  }

  async registerDevice(
    accountId: string,
    sessionId: string,
    deviceId: string,
    pushToken: string,
  ): Promise<void> {
    if (!(await this.accountExists(accountId))) {
      throw new NotificationNotFoundError();
    }
    await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        pushToken,
      ]);
      await manager.query(
        'DELETE FROM notification_device WHERE push_token = $1 AND device_id <> $2',
        [pushToken, deviceId],
      );
      await manager.query(
        `INSERT INTO notification_device (device_id, account_id, session_id, push_token, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (device_id) DO UPDATE
           SET account_id = EXCLUDED.account_id,
               session_id = EXCLUDED.session_id,
               push_token = EXCLUDED.push_token,
               updated_at = now()`,
        [deviceId, accountId, sessionId, pushToken],
      );
    });
  }

  async removeDevice(
    accountId: string,
    sessionId: string,
    deviceId: string,
  ): Promise<void> {
    await this.dataSource
      .getRepository(NotificationDeviceEntity)
      .delete({ accountId, sessionId, deviceId });
  }

  async removeSessionDevices(
    accountId: string,
    sessionId: string,
  ): Promise<void> {
    await this.dataSource
      .getRepository(NotificationDeviceEntity)
      .delete({ accountId, sessionId });
  }

  async getAccount(accountId: string): Promise<AccountContactEntity> {
    const account = await this.dataSource
      .getRepository(AccountContactEntity)
      .findOne({ where: { accountId } });
    if (!account) throw new NotificationNotFoundError();
    return account;
  }

  async listDevices(accountId: string): Promise<NotificationDeviceEntity[]> {
    return this.dataSource
      .getRepository(NotificationDeviceEntity)
      .find({ where: { accountId } });
  }

  async beginDelivery(input: {
    eventId: string;
    accountId: string;
    channel: 'email' | 'push';
    deviceId: string | null;
  }): Promise<number | null> {
    const rows = (await this.dataSource.query(
      `INSERT INTO notification_delivery
         (id, event_id, account_id, channel, device_id, status, attempt_count, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'sending', 1, now())
       ON CONFLICT DO NOTHING
       RETURNING attempt_count`,
      [randomUUID(), input.eventId, input.accountId, input.channel, input.deviceId],
    )) as { attempt_count: number }[];
    if (rows[0]) return Number(rows[0].attempt_count);

    const existing = (await this.dataSource.query(
      `UPDATE notification_delivery
          SET status = 'sending',
              attempt_count = attempt_count + 1,
              updated_at = now()
        WHERE event_id = $1
          AND account_id = $2
          AND channel = $3
          AND device_id IS NOT DISTINCT FROM $4
          AND status = 'pending'
        RETURNING attempt_count`,
      [input.eventId, input.accountId, input.channel, input.deviceId],
    )) as { attempt_count: number }[];
    if (existing[0]) return Number(existing[0].attempt_count);

    const reclaimed = (await this.dataSource.query(
      `UPDATE notification_delivery
          SET status = 'sending',
              attempt_count = attempt_count + 1,
              updated_at = now()
        WHERE event_id = $1
          AND account_id = $2
          AND channel = $3
          AND device_id IS NOT DISTINCT FROM $4
          AND status = 'sending'
          AND updated_at < now() - interval '60 seconds'
        RETURNING attempt_count`,
      [input.eventId, input.accountId, input.channel, input.deviceId],
    )) as { attempt_count: number }[];
    if (reclaimed[0]) return Number(reclaimed[0].attempt_count);
    return null;
  }

  async isDeliveryTerminal(input: {
    eventId: string;
    accountId: string;
    channel: 'email' | 'push';
    deviceId: string | null;
  }): Promise<boolean> {
    const rows = (await this.dataSource.query(
      `SELECT status
         FROM notification_delivery
        WHERE event_id = $1
          AND account_id = $2
          AND channel = $3
          AND device_id IS NOT DISTINCT FROM $4`,
      [input.eventId, input.accountId, input.channel, input.deviceId],
    )) as { status: string }[];
    return rows[0]?.status === 'sent' || rows[0]?.status === 'failed';
  }

  async completeDelivery(input: {
    eventId: string;
    accountId: string;
    channel: 'email' | 'push';
    deviceId: string | null;
    status: 'sent' | 'pending' | 'failed';
    error?: string;
  }): Promise<void> {
    await this.dataSource.query(
      `UPDATE notification_delivery
          SET status = $5, last_error = $6, updated_at = now()
        WHERE event_id = $1
          AND account_id = $2
          AND channel = $3
          AND device_id IS NOT DISTINCT FROM $4`,
      [
        input.eventId,
        input.accountId,
        input.channel,
        input.deviceId,
        input.status,
        input.error ?? null,
      ],
    );
  }

  async rejectDevice(accountId: string, deviceId: string): Promise<void> {
    await this.dataSource
      .getRepository(NotificationDeviceEntity)
      .delete({ accountId, deviceId });
  }

  readonly maxDeliveryAttempts = MAX_DELIVERY_ATTEMPTS;

  private async countUnreadFromDatabase(accountId: string): Promise<number> {
    const row = (await this.dataSource
      .getRepository(NotificationEntity)
      .createQueryBuilder('entry')
      .select('COUNT(*)', 'count')
      .where('entry.accountId = :accountId', { accountId })
      .andWhere('entry.readAt IS NULL')
      .getRawOne<{ count: string }>())!;
    return Number(row.count);
  }

  private async accountExists(accountId: string): Promise<boolean> {
    return this.dataSource
      .getRepository(AccountContactEntity)
      .exists({ where: { accountId } });
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function toInboxEntry(
  row: NotificationEntity,
  language: 'ar' | 'en',
): InboxEntry {
  const parameters = row.parameters;
  const message = renderNotificationMessage(
    row.messageCode,
    parameters,
    language,
  );
  return {
    id: row.id,
    title: message.title,
    body: message.body,
    occurredAt: row.occurredAt.toISOString(),
    read: row.readAt !== null,
    targetType: parameters.ticketId ? 'ticket' : 'booking',
    targetId: parameters.ticketId ?? parameters.bookingReference ?? '',
    bookingReference: parameters.bookingReference ?? '',
    ticketId: parameters.ticketId ?? '',
  };
}

function encodeCursor(row: NotificationEntity): string {
  return Buffer.from(
    JSON.stringify({ occurredAt: row.occurredAt.toISOString(), id: row.id }),
  ).toString('base64url');
}

function decodeCursor(cursor: string): { occurredAt: string; id: string } {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).occurredAt === 'string' &&
      !Number.isNaN(Date.parse((parsed as Record<string, string>).occurredAt)) &&
      typeof (parsed as Record<string, unknown>).id === 'string'
    ) {
      return {
        occurredAt: (parsed as Record<string, string>).occurredAt,
        id: (parsed as Record<string, string>).id,
      };
    }
  } catch {
    // A malformed opaque cursor is a client error, not an empty first page.
  }
  throw new NotificationInputError('Invalid inbox cursor');
}
