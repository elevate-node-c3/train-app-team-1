import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateNotificationInbox1761314900000 implements MigrationInterface {
  name = 'CreateNotificationInbox1761314900000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE notification_account (
        account_id uuid PRIMARY KEY,
        email text NOT NULL,
        language text NOT NULL CHECK (language IN ('ar', 'en')),
        updated_at timestamptz NOT NULL DEFAULT now(),
        unread_version bigint NOT NULL DEFAULT 0
      )
    `);
    await queryRunner.query(`
      CREATE TABLE notification (
        id uuid PRIMARY KEY,
        event_id uuid NOT NULL,
        account_id uuid NOT NULL,
        message_code text NOT NULL,
        parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
        occurred_at timestamptz NOT NULL,
        read_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_notification_event_account UNIQUE (event_id, account_id),
        CONSTRAINT notification_message_code_allowed CHECK (
          message_code IN (
            'booking_confirmed',
            'ticket_cancelled',
            'refund_completed',
            'trip_delayed',
            'trip_cancelled',
            'trip_reminder'
          )
        ),
        CONSTRAINT notification_parameters_no_secrets CHECK (
          NOT (parameters ?| ARRAY[
            'code',
            'verificationCode',
            'resetCode',
            'nationalId',
            'phoneNumber',
            'qrPayload',
            'shareLink'
          ])
        )
      )
    `);
    await queryRunner.query(`
      CREATE INDEX idx_notification_account_occurred
        ON notification (account_id, occurred_at DESC, id DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX idx_notification_unread_account
        ON notification (account_id) WHERE read_at IS NULL
    `);
    await queryRunner.query(`
      CREATE TABLE notification_device (
        device_id text PRIMARY KEY,
        account_id uuid NOT NULL,
        session_id uuid NOT NULL,
        push_token text NOT NULL UNIQUE,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX idx_notification_device_account
        ON notification_device (account_id)
    `);
    await queryRunner.query(`
      CREATE TABLE notification_delivery (
        id uuid PRIMARY KEY,
        event_id uuid NOT NULL,
        account_id uuid NOT NULL,
        channel text NOT NULL CHECK (channel IN ('email', 'push')),
        device_id text,
        status text NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
        attempt_count integer NOT NULL DEFAULT 0,
        last_error text,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_notification_delivery_email
        ON notification_delivery (event_id, account_id)
        WHERE channel = 'email'
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_notification_delivery_push
        ON notification_delivery (event_id, account_id, device_id)
        WHERE channel = 'push'
    `);
    await queryRunner.query(`
      CREATE INDEX idx_notification_delivery_failed
        ON notification_delivery (updated_at) WHERE status = 'failed'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE notification_delivery');
    await queryRunner.query('DROP TABLE notification_device');
    await queryRunner.query('DROP TABLE notification');
    await queryRunner.query('DROP TABLE notification_account');
  }
}
