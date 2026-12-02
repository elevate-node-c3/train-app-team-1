import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where a channel that gave up is visible to an operator (PLAT-4).
 *
 * TA-113 asks that each delivery be retried with backoff and then recorded as
 * failed somewhere an operator can see. The messaging layer already records the
 * event-level failure on `processed_event` and dead-letters it, but that says
 * nothing about *which* channel failed: an event whose email succeeded and
 * whose push did not looks identical to one that failed outright. This table is
 * per channel, keyed by the same `dedup_key` the inbox and push use, so a
 * repeated failure bumps `attempts` instead of adding a row.
 *
 * `trip_reminder` also gains an attempt count and a terminal `failed` status.
 * Without them a reminder whose delivery kept failing leased itself forever and
 * was never recorded as failed at all.
 */
export class Ta113DeliveryFailures1798000000008 implements MigrationInterface {
  name = 'Ta113DeliveryFailures1798000000008';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE notification_delivery_failure (
        id uuid PRIMARY KEY,
        dedup_key text NOT NULL,
        account_id uuid NOT NULL,
        channel text NOT NULL
          CONSTRAINT chk_delivery_failure_channel CHECK (
            channel IN ('email', 'push', 'inbox')
          ),
        kind text NOT NULL,
        attempts integer NOT NULL DEFAULT 1,
        error_message text NOT NULL,
        first_failed_at timestamptz NOT NULL DEFAULT now(),
        last_failed_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_delivery_failure_dedup_channel
          UNIQUE (dedup_key, channel)
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_delivery_failure_recent
        ON notification_delivery_failure (last_failed_at DESC)
    `);

    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD COLUMN attempts integer NOT NULL DEFAULT 0
    `);

    // The status set gains 'failed'; the old constraint did not allow it.
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP CONSTRAINT IF EXISTS "chk_trip_reminder_status"
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD CONSTRAINT chk_trip_reminder_status
        CHECK (status IN ('scheduled', 'sent', 'cancelled', 'failed'))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP CONSTRAINT IF EXISTS chk_trip_reminder_status
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD CONSTRAINT "chk_trip_reminder_status"
        CHECK (status IN ('scheduled', 'sent', 'cancelled'))
    `);
    await queryRunner.query(
      'ALTER TABLE trip_reminder DROP COLUMN attempts',
    );
    await queryRunner.query('DROP TABLE notification_delivery_failure');
  }
}
