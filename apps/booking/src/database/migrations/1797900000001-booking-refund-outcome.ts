import type { MigrationInterface, QueryRunner } from 'typeorm';

export class BookingRefundOutcome1797900000001 implements MigrationInterface {
  name = 'BookingRefundOutcome1797900000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE ticket
        ADD COLUMN refunded_at_cairo_date date NULL,
        ADD COLUMN refund_attempt_number integer NULL,
        ADD COLUMN refund_failure_code text NULL
    `);
    await queryRunner.query(`
      ALTER TABLE booking_draft
        ADD COLUMN refunded_at_cairo_date date NULL,
        ADD COLUMN refund_failure_code text NULL
    `);
    await queryRunner.query(`
      UPDATE booking_draft
         SET refunded_at_cairo_date = (refunded_at AT TIME ZONE 'Africa/Cairo')::date
       WHERE refunded_at IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE booking_draft
        DROP COLUMN IF EXISTS refund_failure_code,
        DROP COLUMN IF EXISTS refunded_at_cairo_date
    `);
    await queryRunner.query(`
      ALTER TABLE ticket
        DROP COLUMN IF EXISTS refund_failure_code,
        DROP COLUMN IF EXISTS refund_attempt_number,
        DROP COLUMN IF EXISTS refunded_at_cairo_date
    `);
  }
}