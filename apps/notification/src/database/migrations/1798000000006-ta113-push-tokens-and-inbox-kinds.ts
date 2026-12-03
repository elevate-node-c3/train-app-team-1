import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * TA-113 on top of TA-112's inbox.
 *
 * `device_push_token` is keyed by the token, not by the account, because the
 * token is the device's identity: re-registering it under another account
 * moves it, so a phone that changed hands stops receiving the old account's
 * pushes without needing a cleanup pass. TA-112's `push_delivery` records what
 * was sent; this records who to send it to.
 *
 * The two `kind` CHECK constraints are the hard guarantee that a verification
 * or reset code can never be stored in the inbox or the push log (BR-03,
 * BR-53). The lists mirror `NOTIFICATION_KINDS`; a spec fails if they drift.
 */
export class Ta113PushTokensAndInboxKinds1798000000006
  implements MigrationInterface
{
  name = 'Ta113PushTokensAndInboxKinds1798000000006';

  private static readonly KINDS = [
    'TRIP_CANCELLED',
    'TRIP_DELAYED',
    'TRIP_CANCELLED_MID_PAYMENT_REFUNDED',
    'BOOKING_CONFIRMED',
    'TICKET_CANCELLED',
    'REFUND_COMPLETED',
    'TRIP_REMINDER_24H',
    'TRIP_REMINDER_2H',
  ];

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE device_push_token (
        token text PRIMARY KEY,
        account_id uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_device_push_token_account
        ON device_push_token (account_id)
    `);

    const list = Ta113PushTokensAndInboxKinds1798000000006.KINDS.map(
      (kind) => `'${kind}'`,
    ).join(', ');

    await queryRunner.query(`
      ALTER TABLE notification_inbox
        ADD CONSTRAINT chk_notification_inbox_kind
        CHECK (kind IN (${list}))
    `);

    await queryRunner.query(`
      ALTER TABLE push_delivery
        ADD CONSTRAINT chk_push_delivery_kind
        CHECK (kind IN (${list}))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE push_delivery DROP CONSTRAINT chk_push_delivery_kind',
    );
    await queryRunner.query(
      'ALTER TABLE notification_inbox DROP CONSTRAINT chk_notification_inbox_kind',
    );
    await queryRunner.query('DROP TABLE device_push_token');
  }
}
