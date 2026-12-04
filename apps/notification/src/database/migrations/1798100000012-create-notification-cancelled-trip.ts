import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateNotificationCancelledTrip1798100000012
  implements MigrationInterface
{
  name = 'CreateNotificationCancelledTrip1798100000012';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE cancelled_trip (
        trip_id text PRIMARY KEY,
        cancellation_id text,
        cancelled_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE cancelled_trip');
  }
}
