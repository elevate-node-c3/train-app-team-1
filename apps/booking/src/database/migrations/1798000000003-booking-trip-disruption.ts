import type { MigrationInterface, QueryRunner } from 'typeorm';

export class BookingTripDisruption1798000000003
  implements MigrationInterface
{
  name = 'BookingTripDisruption1798000000003';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "ticket"
        ADD COLUMN IF NOT EXISTS "fee_share_piastres" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "boarding_delay_minutes" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "alighting_delay_minutes" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "trip_cancellation_id" uuid,
        ADD COLUMN IF NOT EXISTS "voided_at" timestamptz
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_ticket_trip_status"
      ON "ticket" ("trip_id", "status")
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_ticket_trip_cancellation"
      ON "ticket" ("trip_cancellation_id")
      WHERE "trip_cancellation_id" IS NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "booking_draft"
        ADD COLUMN IF NOT EXISTS "cancellation_reason_key" text
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "cancelled_trip" (
        "trip_id" uuid PRIMARY KEY,
        "cancellation_id" uuid NOT NULL UNIQUE,
        "audit_id" uuid NOT NULL,
        "reason" text NOT NULL,
        "cancelled_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "trip_cancellation_run" (
        "cancellation_id" uuid PRIMARY KEY,
        "trip_id" uuid NOT NULL UNIQUE,
        "audit_id" uuid NOT NULL,
        "train_number" integer NOT NULL,
        "service_date" date NOT NULL,
        "reason" text NOT NULL,
        "cancelled_at" timestamptz NOT NULL,
        "status" varchar(24) NOT NULL DEFAULT 'discovering',
        "total_tickets" integer,
        "total_bookings" integer,
        "voided_tickets" integer NOT NULL DEFAULT 0,
        "refunded_count" integer NOT NULL DEFAULT 0,
        "failed_count" integer NOT NULL DEFAULT 0,
        "notified_bookings" integer NOT NULL DEFAULT 0,
        "total_affected_bookings" integer,
        "seats_closed" boolean NOT NULL DEFAULT false,
        "finished_at" timestamptz,
        "lease_owner" uuid,
        "lease_until" timestamptz,
        "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "chk_trip_cancellation_run_status"
          CHECK ("status" IN ('discovering', 'voiding', 'awaiting_refunds', 'finished'))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_trip_cancellation_run_due"
      ON "trip_cancellation_run" ("next_attempt_at")
      WHERE "status" IN ('discovering', 'voiding')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "trip_cancellation_notified_booking" (
        "cancellation_id" uuid NOT NULL,
        "booking_reference" uuid NOT NULL,
        "notified_at" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("cancellation_id", "booking_reference")
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "trip_delay_applied" (
        "trip_id" uuid NOT NULL,
        "delay_sequence" integer NOT NULL,
        "applied_at" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("trip_id", "delay_sequence")
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "trip_delay_applied"`);
    await queryRunner.query(
      `DROP TABLE IF EXISTS "trip_cancellation_notified_booking"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_trip_cancellation_run_due"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "trip_cancellation_run"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "cancelled_trip"`);
    await queryRunner.query(`
      ALTER TABLE "booking_draft"
        DROP COLUMN IF EXISTS "cancellation_reason_key"
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_ticket_trip_cancellation"`,
    );
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_ticket_trip_status"`);
    await queryRunner.query(`
      ALTER TABLE "ticket"
        DROP COLUMN IF EXISTS "voided_at",
        DROP COLUMN IF EXISTS "trip_cancellation_id",
        DROP COLUMN IF EXISTS "alighting_delay_minutes",
        DROP COLUMN IF EXISTS "boarding_delay_minutes",
        DROP COLUMN IF EXISTS "fee_share_piastres"
    `);
  }
}

