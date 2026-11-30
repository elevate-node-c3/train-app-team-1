import type { MigrationInterface, QueryRunner } from 'typeorm';

export class RefundSourceAndRateLimit1798000000004
  implements MigrationInterface
{
  name = 'RefundSourceAndRateLimit1798000000004';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "refund"
        ADD COLUMN IF NOT EXISTS "source" varchar(32) NOT NULL DEFAULT 'ticket_cancellation'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "refund"
        DROP COLUMN IF EXISTS "source"
    `);
  }
}

