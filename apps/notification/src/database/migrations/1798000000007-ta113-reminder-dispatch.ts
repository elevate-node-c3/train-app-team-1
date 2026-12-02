import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * TA-113's reminder dispatch, on top of TA-112's seeding.
 *
 * TA-112 stored one row per ticket at a fixed 24-hour lead, so the 2-hour
 * reminder BR-53 also asks for had nowhere to live: `lead_hours` plus a
 * unique on (ticket_id, lead_hours) gives each ticket one row per lead.
 *
 * The copy fields are denormalised from `booking.confirmed` at seed time.
 * Notification keeps its own copy of what it needs to render -- it never calls
 * catalog or booking to send a reminder -- and the station names are kept in
 * both languages because the inbox entry is rendered in the reader's language,
 * not the one it was sent in.
 *
 * The partial index serves the only hot query: which reminders are due.
 */
export class Ta113ReminderDispatch1798000000007 implements MigrationInterface {
  name = 'Ta113ReminderDispatch1798000000007';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD COLUMN lead_hours integer NOT NULL DEFAULT 24
          CONSTRAINT chk_trip_reminder_lead_hours CHECK (lead_hours IN (24, 2)),
        ADD COLUMN booking_code text NULL,
        ADD COLUMN origin_name_en text NULL,
        ADD COLUMN origin_name_ar text NULL,
        ADD COLUMN destination_name_en text NULL,
        ADD COLUMN destination_name_ar text NULL,
        ADD COLUMN departure_local_date text NULL,
        ADD COLUMN departure_local_time text NULL
    `);

    /*
     * One row per ticket per lead, instead of one row per ticket. The old
     * constraint came from an inline `UNIQUE` so Postgres named it itself;
     * dropping it by a guessed name would silently leave it in place and every
     * second-lead insert would then violate it. Find it by its column instead.
     */
    await queryRunner.query(`
      DO $$
      DECLARE constraint_name text;
      BEGIN
        SELECT con.conname INTO constraint_name
          FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
         WHERE rel.relname = 'trip_reminder'
           AND con.contype = 'u'
           AND con.conkey = ARRAY[
                 (SELECT attnum FROM pg_attribute
                   WHERE attrelid = rel.oid AND attname = 'ticket_id')
               ]::smallint[];

        IF constraint_name IS NOT NULL THEN
          EXECUTE format(
            'ALTER TABLE trip_reminder DROP CONSTRAINT %I', constraint_name
          );
        END IF;
      END $$;
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD CONSTRAINT uq_trip_reminder_ticket_lead
        UNIQUE (ticket_id, lead_hours)
    `);

    await queryRunner.query(`
      CREATE INDEX idx_trip_reminder_due
        ON trip_reminder (remind_at)
        WHERE status = 'scheduled'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS idx_trip_reminder_due');
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP CONSTRAINT IF EXISTS uq_trip_reminder_ticket_lead
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP COLUMN departure_local_time,
        DROP COLUMN departure_local_date,
        DROP COLUMN destination_name_ar,
        DROP COLUMN destination_name_en,
        DROP COLUMN origin_name_ar,
        DROP COLUMN origin_name_en,
        DROP COLUMN booking_code,
        DROP COLUMN lead_hours
    `);
  }
}
