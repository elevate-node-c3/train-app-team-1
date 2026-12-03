import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Ta113ReminderCancellationTombstones1798000000010 implements MigrationInterface {
  name = 'Ta113ReminderCancellationTombstones1798000000010';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE trip_reminder_ticket_cancellation (
        booking_reference uuid NOT NULL,
        trip_id uuid NOT NULL,
        ticket_id uuid NOT NULL,
        occurred_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (booking_reference, trip_id, ticket_id)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE trip_reminder_leg_cancellation (
        booking_reference uuid NOT NULL,
        trip_id uuid NOT NULL,
        occurred_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (booking_reference, trip_id)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE trip_reminder_leg_cancellation');
    await queryRunner.query('DROP TABLE trip_reminder_ticket_cancellation');
  }
}
