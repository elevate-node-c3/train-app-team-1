import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TripCancellationAndDelays1798000000001
  implements MigrationInterface
{
  name = 'TripCancellationAndDelays1798000000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "dated_trip"
        DROP CONSTRAINT IF EXISTS "chk_dated_trip_status",
        ADD CONSTRAINT "chk_dated_trip_status"
          CHECK ("status" IN ('draft', 'published', 'withdrawn', 'cancelled')),
        ADD COLUMN IF NOT EXISTS "cancellation_id" uuid,
        ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "cancelled_by" uuid,
        ADD COLUMN IF NOT EXISTS "cancellation_reason" text,
        ADD COLUMN IF NOT EXISTS "delay_sequence" integer NOT NULL DEFAULT 0
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_dated_trip_cancellation_id"
      ON "dated_trip" ("cancellation_id")
      WHERE "cancellation_id" IS NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "trip_stop"
        ADD COLUMN IF NOT EXISTS "arrival_delay_minutes" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "departure_delay_minutes" integer NOT NULL DEFAULT 0,
        ADD CONSTRAINT "chk_trip_stop_arrival_delay_non_negative"
          CHECK ("arrival_delay_minutes" >= 0),
        ADD CONSTRAINT "chk_trip_stop_departure_delay_non_negative"
          CHECK ("departure_delay_minutes" >= 0)
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "operations_audit_outcome" (
        "audit_id" uuid PRIMARY KEY REFERENCES "operations_audit"("id") ON DELETE RESTRICT,
        "tickets_affected" integer NOT NULL,
        "completed_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "chk_operations_audit_outcome_tickets"
          CHECK ("tickets_affected" >= 0)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "catalog_cache_invalidation_pending" (
        "id" uuid PRIMARY KEY,
        "kind" varchar(32) NOT NULL,
        "payload" jsonb NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "applied_at" timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_catalog_cache_invalidation_pending_unapplied"
      ON "catalog_cache_invalidation_pending" ("created_at")
      WHERE "applied_at" IS NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_catalog_cache_invalidation_pending_unapplied"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "catalog_cache_invalidation_pending"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "operations_audit_outcome"`);
    await queryRunner.query(`
      ALTER TABLE "trip_stop"
        DROP CONSTRAINT IF EXISTS "chk_trip_stop_departure_delay_non_negative",
        DROP CONSTRAINT IF EXISTS "chk_trip_stop_arrival_delay_non_negative",
        DROP COLUMN IF EXISTS "departure_delay_minutes",
        DROP COLUMN IF EXISTS "arrival_delay_minutes"
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "uq_dated_trip_cancellation_id"`,
    );
    await queryRunner.query(`
      ALTER TABLE "dated_trip"
        DROP COLUMN IF EXISTS "delay_sequence",
        DROP COLUMN IF EXISTS "cancellation_reason",
        DROP COLUMN IF EXISTS "cancelled_by",
        DROP COLUMN IF EXISTS "cancelled_at",
        DROP COLUMN IF EXISTS "cancellation_id",
        DROP CONSTRAINT IF EXISTS "chk_dated_trip_status",
        ADD CONSTRAINT "chk_dated_trip_status"
          CHECK ("status" IN ('draft', 'published', 'withdrawn'))
    `);
  }
}

