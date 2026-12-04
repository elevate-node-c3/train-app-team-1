import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateGatewayOutboxAndDeadLetter1798100000001
  implements MigrationInterface
{
  name = 'CreateGatewayOutboxAndDeadLetter1798100000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE outbox_event (
        id uuid PRIMARY KEY,
        event_type text NOT NULL,
        event_version integer NOT NULL CHECK (event_version > 0),
        routing_key text NOT NULL,
        payload jsonb NOT NULL,
        correlation_id text NOT NULL,
        producer text NOT NULL,
        occurred_at timestamptz NOT NULL,
        published_at timestamptz,
        attempt_count integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        last_error text
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_outbox_event_unpublished
        ON outbox_event (next_attempt_at, occurred_at)
        WHERE published_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE dead_letter_message (
        id uuid PRIMARY KEY,
        service text NOT NULL,
        queue_name text NOT NULL,
        event_id text,
        event_type text NOT NULL,
        event_version integer,
        correlation_id text NOT NULL,
        failure_reason text NOT NULL,
        death_reason text NOT NULL,
        attempts integer NOT NULL DEFAULT 1,
        first_failed_at timestamptz NOT NULL DEFAULT now(),
        last_failed_at timestamptz NOT NULL DEFAULT now(),
        raw_payload text NOT NULL,
        raw_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
        status text NOT NULL DEFAULT 'dead_lettered'
          CHECK (status IN ('dead_lettered', 'replayed')),
        replayed_at timestamptz,
        replayed_by text
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_dead_letter_queue_event
        ON dead_letter_message (queue_name, event_id)
        WHERE event_id IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE INDEX idx_dead_letter_status_queue
        ON dead_letter_message (status, queue_name, last_failed_at DESC)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE dead_letter_message');
    await queryRunner.query('DROP TABLE outbox_event');
  }
}
