import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateReconciliationTables1798100000002
  implements MigrationInterface
{
  name = 'CreateReconciliationTables1798100000002';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "reconciliation_run" (
        "id" uuid PRIMARY KEY,
        "window_type" text NOT NULL CHECK ("window_type" IN ('recent', 'daily')),
        "window_from" timestamptz NOT NULL,
        "window_to" timestamptz NOT NULL,
        "grace_cutoff" timestamptz NOT NULL,
        "status" text NOT NULL CHECK ("status" IN ('running', 'completed', 'aborted')),
        "actor_type" text NOT NULL CHECK ("actor_type" IN ('job', 'operator')),
        "actor_account_id" text,
        "correlation_id" text NOT NULL,
        "stripe_intents_scanned" integer NOT NULL DEFAULT 0,
        "stripe_refunds_scanned" integer NOT NULL DEFAULT 0,
        "findings_count" integer NOT NULL DEFAULT 0,
        "repairs_count" integer NOT NULL DEFAULT 0,
        "failure_reason" text,
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "finished_at" timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_reconciliation_run_started"
      ON "reconciliation_run" ("started_at" DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "reconciliation_discrepancy" (
        "id" uuid PRIMARY KEY,
        "discrepancy_key" text NOT NULL UNIQUE,
        "category" text NOT NULL,
        "status" text NOT NULL CHECK ("status" IN ('open', 'flagged', 'repaired', 'resolved')),
        "booking_reference" uuid,
        "payment_reference" uuid,
        "refund_id" uuid,
        "stripe_object_id" text,
        "reason" text NOT NULL,
        "before_state" jsonb NOT NULL,
        "after_state" jsonb,
        "actor_type" text NOT NULL CHECK ("actor_type" IN ('job', 'operator')),
        "actor_account_id" text,
        "first_detected_at" timestamptz NOT NULL DEFAULT now(),
        "last_detected_at" timestamptz NOT NULL DEFAULT now(),
        "repaired_at" timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_reconciliation_discrepancy_status"
      ON "reconciliation_discrepancy" ("status", "last_detected_at" DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "reconciliation_audit" (
        "id" uuid PRIMARY KEY,
        "run_id" uuid NOT NULL REFERENCES "reconciliation_run"("id"),
        "discrepancy_key" text NOT NULL,
        "category" text NOT NULL,
        "action" text NOT NULL CHECK ("action" IN ('found', 'repaired', 'flagged', 'aborted')),
        "booking_reference" uuid,
        "payment_reference" uuid,
        "refund_id" uuid,
        "stripe_object_id" text,
        "reason" text NOT NULL,
        "before_state" jsonb NOT NULL,
        "after_state" jsonb,
        "actor_type" text NOT NULL CHECK ("actor_type" IN ('job', 'operator')),
        "actor_account_id" text,
        "correlation_id" text NOT NULL,
        "occurred_at" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_reconciliation_audit_occurred"
      ON "reconciliation_audit" ("occurred_at" DESC)
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_reconciliation_audit_category_action"
      ON "reconciliation_audit" ("category", "action", "occurred_at" DESC)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS "reconciliation_audit"');
    await queryRunner.query(
      'DROP TABLE IF EXISTS "reconciliation_discrepancy"',
    );
    await queryRunner.query('DROP TABLE IF EXISTS "reconciliation_run"');
  }
}
