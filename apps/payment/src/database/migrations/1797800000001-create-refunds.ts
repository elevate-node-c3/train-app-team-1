import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateRefunds1797800000001 implements MigrationInterface {
  name = 'CreateRefunds1797800000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE refund (
        id uuid PRIMARY KEY,
        charge_id uuid NOT NULL REFERENCES payment_charge(id),
        booking_reference uuid NOT NULL,
        scope varchar(8) NOT NULL CHECK (scope IN ('ticket', 'booking')),
        ticket_id uuid NULL,
        account_id uuid NOT NULL,
        amount_piastres integer NOT NULL CHECK (amount_piastres > 0),
        status varchar(16) NOT NULL CHECK (status IN ('pending', 'refunded', 'failed')),
        request_key text NOT NULL UNIQUE,
        current_attempt_id uuid NULL,
        failure_code text NULL,
        failure_message text NULL,
        retryable boolean NOT NULL DEFAULT false,
        refunded_at_cairo_date date NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE TABLE refund_attempt (
        id uuid PRIMARY KEY,
        refund_id uuid NOT NULL REFERENCES refund(id) ON DELETE CASCADE,
        attempt_number integer NOT NULL,
        status varchar(16) NOT NULL CHECK (status IN ('queued', 'executing', 'submitted', 'succeeded', 'failed', 'canceled')),
        stripe_idempotency_key text NOT NULL UNIQUE,
        stripe_refund_id varchar(128) NULL UNIQUE,
        stripe_status varchar(32) NULL,
        stripe_response jsonb NULL,
        failure_code text NULL,
        failure_message text NULL,
        retryable boolean NOT NULL DEFAULT false,
        lease_owner text NULL,
        lease_until timestamptz NULL,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        attempt_count integer NOT NULL DEFAULT 0,
        dispatched_at timestamptz NULL,
        first_submitted_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (refund_id, attempt_number)
      )
    `);

    await queryRunner.query(`
      ALTER TABLE refund
        ADD CONSTRAINT refund_current_attempt_fk
        FOREIGN KEY (current_attempt_id) REFERENCES refund_attempt(id)
        ON DELETE SET NULL
    `);

    await queryRunner.query(`
      CREATE TABLE refund_retry_audit (
        id uuid PRIMARY KEY,
        refund_id uuid NOT NULL REFERENCES refund(id) ON DELETE CASCADE,
        from_attempt_id uuid NULL REFERENCES refund_attempt(id) ON DELETE SET NULL,
        to_attempt_id uuid NULL REFERENCES refund_attempt(id) ON DELETE SET NULL,
        operator_account_id uuid NOT NULL,
        request_key text NOT NULL UNIQUE,
        retried_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      ALTER TABLE payment_charge
        ADD COLUMN refund_blocked boolean NOT NULL DEFAULT false
    `);

    await queryRunner.query(`
      CREATE INDEX refund_charge_id_idx ON refund (charge_id)
    `);
    await queryRunner.query(`
      CREATE INDEX refund_attempt_refund_id_idx ON refund_attempt (refund_id)
    `);
    await queryRunner.query(`
      CREATE INDEX refund_attempt_next_attempt_idx ON refund_attempt (next_attempt_at)
        WHERE status IN ('queued', 'executing')
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS refund_attempt_next_attempt_idx');
    await queryRunner.query('DROP INDEX IF EXISTS refund_attempt_refund_id_idx');
    await queryRunner.query('DROP INDEX IF EXISTS refund_charge_id_idx');
    await queryRunner.query('ALTER TABLE payment_charge DROP COLUMN IF EXISTS refund_blocked');
    await queryRunner.query('DROP TABLE IF EXISTS refund_retry_audit');
    await queryRunner.query('ALTER TABLE refund DROP CONSTRAINT IF EXISTS refund_current_attempt_fk');
    await queryRunner.query('DROP TABLE IF EXISTS refund_attempt');
    await queryRunner.query('DROP TABLE IF EXISTS refund');
  }
}