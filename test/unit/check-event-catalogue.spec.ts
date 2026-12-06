import { describe, expect, it } from 'vitest';

import {
  audit,
  documented,
  type Flow,
} from '../../scripts/check-event-catalogue.js';

/**
 * A check that cannot fail is decoration. These cases are the four ways the
 * catalogue and the code drift apart, plus the one shape that is allowed.
 */

function flow(event: string, producers: string[], consumers: string[]): Flow {
  return {
    event,
    producers: new Set(producers),
    consumers: new Set(consumers),
  };
}

function flows(...entries: Flow[]): Map<string, Flow> {
  return new Map(entries.map((entry) => [entry.event, entry]));
}

const TABLE = `
| Event | Producer | Consumers |
| --- | --- | --- |
| \`identity.account.registered\` | identity | notification |
| \`catalog.trip.cancelled\` | catalog | booking, inventory |
| \`booking.abandoned\` | booking | - |
`;

describe('event catalogue: reading the table', () => {
  it('reads the producer and splits the consumers', () => {
    const rows = documented(TABLE);

    expect(rows).toEqual([
      {
        event: 'identity.account.registered',
        producer: 'identity',
        consumers: ['notification'],
      },
      {
        event: 'catalog.trip.cancelled',
        producer: 'catalog',
        consumers: ['booking', 'inventory'],
      },
      { event: 'booking.abandoned', producer: 'booking', consumers: [] },
    ]);
  });
});

describe('event catalogue: catching drift', () => {
  const rows = documented(TABLE);

  it('passes when the table and the code agree', () => {
    const found = flows(
      flow('identity.account.registered', ['identity'], ['notification']),
      flow('catalog.trip.cancelled', ['catalog'], ['inventory', 'booking']),
      flow('booking.abandoned', ['booking'], []),
    );

    expect(audit(found, rows)).toEqual([]);
  });

  it('catches an event the code publishes and the table never mentions', () => {
    const found = flows(flow('payment.refund.completed', ['payment'], []));

    expect(audit(found, rows).map((f) => f.code)).toContain(
      'undocumented-event',
    );
  });

  it('catches the wrong producer', () => {
    const found = flows(
      flow('identity.account.registered', ['booking'], ['notification']),
    );

    expect(audit(found, rows).map((f) => f.code)).toContain(
      'producer-mismatch',
    );
  });

  it('catches a consumer the table forgot, and one it invented', () => {
    const missed = flows(
      flow(
        'catalog.trip.cancelled',
        ['catalog'],
        ['booking', 'inventory', 'notification'],
      ),
    );
    expect(audit(missed, rows).map((f) => f.code)).toContain(
      'consumer-mismatch',
    );

    const invented = flows(
      flow('catalog.trip.cancelled', ['catalog'], ['booking']),
    );
    expect(audit(invented, rows).map((f) => f.code)).toContain(
      'consumer-mismatch',
    );
  });

  it('catches a row for an event no module touches', () => {
    const found = flows(
      flow('identity.account.registered', ['identity'], ['notification']),
    );

    // catalog.trip.cancelled and booking.abandoned are in the table only.
    expect(
      audit(found, rows).filter((f) => f.code === 'documented-but-absent'),
    ).toHaveLength(2);
  });

  it('allows a row that declares the key is wired to nothing', () => {
    const notWired = documented(
      '| Event | Producer | Consumers |\n| --- | --- | --- |\n' +
        '| `payment.charge.failed` | - | - |\n',
    );

    expect(audit(new Map(), notWired)).toEqual([]);
  });
});
