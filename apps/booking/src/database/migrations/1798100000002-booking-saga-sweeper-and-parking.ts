import type { MigrationInterface, QueryRunner } from 'typeorm';

export class BookingSagaSweeperAndParking1798100000002
  implements MigrationInterface
{
  name = 'BookingSagaSweeperAndParking1798100000002';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "booking_draft"
        ADD COLUMN IF NOT EXISTS "parked_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "parked_reason" text
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_booking_draft_parked"
      ON "booking_draft" ("parked_at" DESC)
      WHERE "parked_at" IS NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "trip_cancellation_run"
        ADD COLUMN IF NOT EXISTS "sweep_attempts" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "last_sweep_error" text,
        ADD COLUMN IF NOT EXISTS "parked_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "parked_reason" text,
        ADD COLUMN IF NOT EXISTS "created_at" timestamptz NOT NULL DEFAULT now()
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_trip_cancellation_run_parked"
      ON "trip_cancellation_run" ("parked_at" DESC)
      WHERE "parked_at" IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "saga_sweep_audit" (
        "id" uuid PRIMARY KEY,
        "sweep_run_id" uuid NOT NULL,
        "target_type" text NOT NULL CHECK ("target_type" IN ('booking_draft', 'trip_cancellation_run')),
        "target_id" uuid NOT NULL,
        "flow_state_before" text NOT NULL,
        "saga_step_before" text,
        "flow_state_after" text NOT NULL,
        "saga_step_after" text,
        "action" text NOT NULL CHECK ("action" IN ('resumed', 'compensated', 'parked', 'unparked')),
        "reason" text NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "actor_type" text NOT NULL CHECK ("actor_type" IN ('job', 'operator')),
        "actor_account_id" text,
        "correlation_id" text NOT NULL,
        "occurred_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_saga_sweep_audit_occurred"
      ON "saga_sweep_audit" ("occurred_at" DESC)
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_saga_sweep_audit_target"
      ON "saga_sweep_audit" ("target_id", "occurred_at" DESC)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS "saga_sweep_audit"');
    await queryRunner.query(
      'DROP INDEX IF EXISTS "idx_trip_cancellation_run_parked"',
    );
    await queryRunner.query(`
      ALTER TABLE "trip_cancellation_run"
        DROP COLUMN IF EXISTS "created_at",
        DROP COLUMN IF EXISTS "parked_reason",
        DROP COLUMN IF EXISTS "parked_at",
        DROP COLUMN IF EXISTS "last_sweep_error",
        DROP COLUMN IF EXISTS "sweep_attempts"
    `);
    await queryRunner.query('DROP INDEX IF EXISTS "idx_booking_draft_parked"');
    await queryRunner.query(`
      ALTER TABLE "booking_draft"
        DROP COLUMN IF EXISTS "parked_reason",
        DROP COLUMN IF EXISTS "parked_at"
    `);
  }
}
