import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  NOTIFICATION_KINDS,
  isNotificationKind,
} from './notification-kinds.js';

const MIGRATION = new URL(
  '../../database/migrations/1798000000006-ta113-push-tokens-and-inbox-kinds.ts',
  import.meta.url,
);

describe('notification kinds', () => {
  it('cannot hold a verification or reset code', () => {
    expect(isNotificationKind('VERIFICATION_CODE')).toBe(false);
    expect(isNotificationKind('PASSWORD_RESET')).toBe(false);
    expect(
      NOTIFICATION_KINDS.some(
        (kind) => kind.includes('CODE') || kind.includes('RESET'),
      ),
    ).toBe(false);
  });

  /**
   * The CHECK constraint is the real guarantee, so the SQL list and this one
   * must not drift. A migration is frozen history and cannot import the const,
   * hence the comparison against its source.
   */
  it('matches the CHECK constraint list in the migration', () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    const block = sql.slice(
      sql.indexOf('KINDS = ['),
      sql.indexOf('];', sql.indexOf('KINDS = [')),
    );
    const listed = block.match(/'[A-Z0-9_]+'/g)?.map((q) => q.slice(1, -1));

    expect(listed).toEqual([...NOTIFICATION_KINDS]);
  });

  it('covers every kind the code actually writes', () => {
    // Guards against a consumer inventing a kind the constraint would reject.
    for (const kind of [
      'TRIP_CANCELLED',
      'TRIP_DELAYED',
      'TRIP_CANCELLED_MID_PAYMENT_REFUNDED',
    ]) {
      expect(isNotificationKind(kind)).toBe(true);
    }
  });
});
