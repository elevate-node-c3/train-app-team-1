import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TripClosureAndDelay1798000000002 implements MigrationInterface {
  name = 'TripClosureAndDelay1798000000002';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "inventory_trip"
        ADD COLUMN IF NOT EXISTS "closed_reason" varchar(24),
        ADD COLUMN IF NOT EXISTS "delay_sequence" integer NOT NULL DEFAULT 0,
        ADD CONSTRAINT "chk_inventory_trip_closed_reason"
          CHECK ("closed_reason" IS NULL OR "closed_reason" IN ('cancelled', 'withdrawn'))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "inventory_trip"
        DROP CONSTRAINT IF EXISTS "chk_inventory_trip_closed_reason",
        DROP COLUMN IF EXISTS "delay_sequence",
        DROP COLUMN IF EXISTS "closed_reason"
    `);
  }
}

