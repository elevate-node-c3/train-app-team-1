import type { MigrationInterface, QueryRunner } from 'typeorm';

export class NotificationInboxPushReminders1798000000005
  implements MigrationInterface
{
  name = 'NotificationInboxPushReminders1798000000005';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "outbox_event" (
        "id" uuid PRIMARY KEY,
        "event_type" text NOT NULL,
        "event_version" integer NOT NULL CHECK ("event_version" > 0),
        "routing_key" text NOT NULL,
        "payload" jsonb NOT NULL,
        "correlation_id" text NOT NULL,
        "producer" text NOT NULL,
        "occurred_at" timestamptz NOT NULL,
        "published_at" timestamptz,
        "attempt_count" integer NOT NULL DEFAULT 0,
        "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
        "last_error" text
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_outbox_event_unpublished"
      ON "outbox_event" ("next_attempt_at", "occurred_at")
      WHERE "published_at" IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "notification_inbox" (
        "id" uuid PRIMARY KEY,
        "account_id" uuid NOT NULL,
        "dedup_key" text NOT NULL UNIQUE,
        "kind" varchar(48) NOT NULL,
        "title_en" text NOT NULL,
        "title_ar" text NOT NULL,
        "body_en" text NOT NULL,
        "body_ar" text NOT NULL,
        "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "read_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_notification_inbox_account_created"
      ON "notification_inbox" ("account_id", "created_at" DESC, "id" DESC)
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_notification_inbox_account_unread"
      ON "notification_inbox" ("account_id")
      WHERE "read_at" IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "push_delivery" (
        "id" uuid PRIMARY KEY,
        "account_id" uuid NOT NULL,
        "dedup_key" text NOT NULL UNIQUE,
        "kind" varchar(48) NOT NULL,
        "language" varchar(2) NOT NULL,
        "title" text NOT NULL,
        "body" text NOT NULL,
        "data" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "sent_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_push_delivery_account"
      ON "push_delivery" ("account_id", "sent_at" DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "trip_reminder" (
        "id" uuid PRIMARY KEY,
        "booking_reference" uuid NOT NULL,
        "ticket_id" uuid NOT NULL UNIQUE,
        "trip_id" uuid NOT NULL,
        "account_id" uuid NOT NULL,
        "boarding_station_id" uuid NOT NULL,
        "scheduled_departure_at" timestamptz NOT NULL,
        "effective_departure_at" timestamptz NOT NULL,
        "boarding_delay_minutes" integer NOT NULL DEFAULT 0,
        "remind_at" timestamptz NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'scheduled',
        "sent_at" timestamptz,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "chk_trip_reminder_status"
          CHECK ("status" IN ('scheduled', 'sent', 'cancelled'))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_trip_reminder_trip"
      ON "trip_reminder" ("trip_id", "status")
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_trip_reminder_due"
      ON "trip_reminder" ("remind_at")
      WHERE "status" = 'scheduled'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "trip_reminder"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "push_delivery"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "notification_inbox"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "outbox_event"`);
  }
}

