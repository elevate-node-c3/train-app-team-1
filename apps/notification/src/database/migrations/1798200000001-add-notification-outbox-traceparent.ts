import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddNotificationOutboxTraceparent1798200000001 implements MigrationInterface {
  name = 'AddNotificationOutboxTraceparent1798200000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    // Nullable: rows written before this column, and producers running with
    // tracing off, carry no trace context.
    await queryRunner.query(
      `ALTER TABLE "outbox_event" ADD COLUMN IF NOT EXISTS "traceparent" text`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "outbox_event" DROP COLUMN IF EXISTS "traceparent"`,
    );
  }
}
