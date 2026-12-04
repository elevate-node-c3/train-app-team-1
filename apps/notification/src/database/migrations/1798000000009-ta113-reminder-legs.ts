import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Ta113ReminderLegs1798000000009 implements MigrationInterface {
  name = 'Ta113ReminderLegs1798000000009';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD COLUMN destination_station_id uuid,
        ADD COLUMN train_number integer,
        ADD COLUMN drop_reason text,
        ADD COLUMN lease_until timestamptz
    `);
    await queryRunner.query(`
      UPDATE trip_reminder
         SET destination_station_id = boarding_station_id
       WHERE destination_station_id IS NULL
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ALTER COLUMN destination_station_id SET NOT NULL,
        DROP CONSTRAINT IF EXISTS chk_trip_reminder_status,
        ADD CONSTRAINT chk_trip_reminder_status
          CHECK (status IN ('scheduled', 'sent', 'cancelled', 'failed', 'dropped'))
    `);

    await queryRunner.query(`
      CREATE TABLE trip_reminder_ticket (
        reminder_id uuid NOT NULL
          REFERENCES trip_reminder(id) ON DELETE CASCADE,
        ticket_id uuid NOT NULL,
        passenger_ref text,
        passenger_name text,
        coach_number integer,
        seat_number text,
        status varchar(16) NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'cancelled')),
        PRIMARY KEY (reminder_id, ticket_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX idx_trip_reminder_ticket_active
        ON trip_reminder_ticket (reminder_id)
        WHERE status = 'active'
    `);
    await queryRunner.query(`
      INSERT INTO trip_reminder_ticket (reminder_id, ticket_id, status)
      SELECT id, ticket_id,
             CASE WHEN status = 'cancelled' THEN 'cancelled' ELSE 'active' END
        FROM trip_reminder
      ON CONFLICT (reminder_id, ticket_id) DO NOTHING
    `);

    await queryRunner.query(`
      CREATE TEMP TABLE ta113_reminder_leg_merge ON COMMIT DROP AS
      SELECT id,
             first_value(id) OVER (
               PARTITION BY booking_reference, trip_id, boarding_station_id,
                            destination_station_id, lead_hours
               ORDER BY id
             ) AS keep_id
        FROM trip_reminder
    `);
    await queryRunner.query(`
      INSERT INTO trip_reminder_ticket (
        reminder_id, ticket_id, passenger_ref, passenger_name,
        coach_number, seat_number, status
      )
      SELECT mapping.keep_id, ticket.ticket_id, ticket.passenger_ref,
             ticket.passenger_name, ticket.coach_number, ticket.seat_number,
             ticket.status
        FROM ta113_reminder_leg_merge mapping
        JOIN trip_reminder_ticket ticket
          ON ticket.reminder_id = mapping.id
       WHERE mapping.id <> mapping.keep_id
      ON CONFLICT (reminder_id, ticket_id) DO NOTHING
    `);
    await queryRunner.query(`
      WITH grouped AS (
        SELECT mapping.keep_id,
               bool_or(reminder.status = 'scheduled') AS has_scheduled,
               bool_or(reminder.status = 'sent') AS has_sent,
               bool_or(reminder.status = 'failed') AS has_failed,
               bool_or(reminder.status = 'dropped') AS has_dropped,
               min(reminder.remind_at)
                 FILTER (WHERE reminder.status = 'scheduled') AS next_remind_at,
               max(reminder.effective_departure_at) AS effective_departure_at,
               max(reminder.boarding_delay_minutes) AS boarding_delay_minutes,
               max(reminder.sent_at) AS sent_at
          FROM ta113_reminder_leg_merge mapping
          JOIN trip_reminder reminder ON reminder.id = mapping.id
         GROUP BY mapping.keep_id
      )
      UPDATE trip_reminder keep
         SET status = CASE
               WHEN grouped.has_scheduled THEN 'scheduled'
               WHEN grouped.has_sent THEN 'sent'
               WHEN grouped.has_failed THEN 'failed'
               WHEN grouped.has_dropped THEN 'dropped'
               ELSE 'cancelled'
             END,
             remind_at = COALESCE(grouped.next_remind_at, keep.remind_at),
             effective_departure_at = grouped.effective_departure_at,
             boarding_delay_minutes = grouped.boarding_delay_minutes,
             sent_at = grouped.sent_at
        FROM grouped
       WHERE keep.id = grouped.keep_id
    `);
    await queryRunner.query(`
      DELETE FROM trip_reminder reminder
       USING ta113_reminder_leg_merge mapping
       WHERE reminder.id = mapping.id
         AND mapping.id <> mapping.keep_id
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP CONSTRAINT IF EXISTS uq_trip_reminder_ticket_lead,
        ADD CONSTRAINT uq_trip_reminder_leg_lead
          UNIQUE (
            booking_reference, trip_id, boarding_station_id,
            destination_station_id, lead_hours
          )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP CONSTRAINT IF EXISTS uq_trip_reminder_leg_lead,
        DROP CONSTRAINT IF EXISTS chk_trip_reminder_status,
        ADD CONSTRAINT chk_trip_reminder_status
          CHECK (status IN ('scheduled', 'sent', 'cancelled', 'failed'))
    `);
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        ADD CONSTRAINT uq_trip_reminder_ticket_lead
          UNIQUE (ticket_id, lead_hours)
    `);
    await queryRunner.query('DROP TABLE trip_reminder_ticket');
    await queryRunner.query(`
      ALTER TABLE trip_reminder
        DROP COLUMN drop_reason,
        DROP COLUMN lease_until,
        DROP COLUMN train_number,
        DROP COLUMN destination_station_id
    `);
  }
}
