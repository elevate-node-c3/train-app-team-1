import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { seedSearchE2e } from '../../apps/catalog/src/database/seeds/today-trips.js';
import {
  FULL_STACK,
  compose,
  composeUpBuild,
  seedStaff,
  waitForGateway,
  waitForSeats,
  waitForServiceReady,
} from './support/stack.js';
import {
  bookUpToHold,
  call,
  createTraveller,
  searchTrips,
  seededDepartureDate,
  type Traveller,
} from './support/journey.js';
import {
  APP_SERVICES,
  logLinesContaining,
  serviceLogs,
  traceById,
  tracesByTag,
  waitForTrace,
} from './support/telemetry.js';

/**
 * TA-116 acceptance criteria that are checked by reading back what the running
 * stack reported: the traces in Jaeger and the logs of all seven services.
 *
 * Runs against the stack already up, so it never calls startStack: these
 * assertions are about a booking that crossed real services.
 */

let traveller: Traveller;
let booking: { bookingReference: string; correlationId: string };

/**
 * A booking crosses every service, so the stack and its seed are brought up
 * here rather than inherited: catalog needs the trips and inventory has to be
 * running when `catalog.trip.published` is published, or the trips exist with
 * no seats behind them.
 */
beforeAll(async () => {
  composeUpBuild(FULL_STACK);
  await waitForGateway();
  for (const service of [
    'identity',
    'catalog',
    'inventory',
    'notification',
  ] as const) {
    await waitForServiceReady(service);
  }

  seedStaff();
  await seedSearchE2e();

  traveller = await createTraveller();
  await waitForSeats(async () => {
    const found = await searchTrips(
      traveller.accessToken,
      seededDepartureDate(),
    );
    return found.body?.data?.trips;
  });

  booking = await bookUpToHold(traveller);
}, 1_800_000);

describe('AC-1: one booking, one story in Jaeger', () => {
  it('returns the whole booking when its reference is searched', async () => {
    // Each service batches its spans, so wait for the whole fan-out to land
    // rather than reading the trace as soon as the gateway's part arrives.
    const traces = await waitForTrace(
      'a booking trace holding the gateway, booking and inventory',
      () =>
        tracesByTag('gateway', {
          'booking.reference': booking.bookingReference,
        }),
      (found) =>
        found.some((trace) =>
          ['gateway', 'booking', 'inventory'].every((service) =>
            trace.services.includes(service),
          ),
        ),
    );

    expect(traces.length).toBeGreaterThan(0);
    const trace = traces.sort((a, b) => b.spans.length - a.spans.length)[0];

    // The HTTP request, the gRPC calls it fanned out into, and their queries.
    expect(trace.services).toContain('gateway');
    expect(trace.services).toContain('booking');
    expect(trace.services).toContain('inventory');

    const operations = trace.spans.map((span) => span.operationName);
    expect(operations.some((name) => name.includes('SubmitBooking'))).toBe(
      true,
    );
    expect(operations.some((name) => name.includes('CreateHold'))).toBe(true);
    expect(operations.some((name) => name.startsWith('pg.query'))).toBe(true);
  });

  it('keeps the booking on one trace rather than one per service', async () => {
    const traces = await waitForTrace('the booking trace', () =>
      tracesByTag('gateway', {
        'booking.reference': booking.bookingReference,
      }),
    );
    const trace = traces.sort((a, b) => b.spans.length - a.spans.length)[0];

    expect(new Set(trace.spans.map((span) => span.traceID)).size).toBe(1);
    expect(trace.services.length).toBeGreaterThanOrEqual(3);
  });
});

describe('AC-2: an event published through the outbox keeps its trace', () => {
  it('stores the producing transaction trace on the outbox row', () => {
    // Identity's sign-up is the shortest producer-to-consumer path in the stack.
    const rows = execFileSync(
      'docker',
      [
        'compose',
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'identity',
        '-d',
        'identity',
        '-t',
        '-A',
        '-c',
        "select count(*) from outbox_event where traceparent is not null and occurred_at > now() - interval '30 minutes'",
      ],
      { encoding: 'utf8', timeout: 60_000 },
    ).trim();

    expect(Number(rows)).toBeGreaterThan(0);
  });

  it('puts the consumer on the same trace as the request that caused the event', async () => {
    const traceparent = execFileSync(
      'docker',
      [
        'compose',
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'identity',
        '-d',
        'identity',
        '-t',
        '-A',
        '-c',
        'select traceparent from outbox_event where traceparent is not null order by occurred_at desc limit 1',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    ).trim();

    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

    // The relay publishes inside this trace, so the consumer's work joins it.
    const traceId = traceparent.split('-')[1];
    const trace = await waitForTrace(
      'the producing trace to carry more than the request',
      async () => {
        const found = await traceById(traceId);
        return found ? [found] : [];
      },
      (traces) => traces.length > 0 && traces[0].spans.length > 1,
    );

    expect(trace[0].traceID).toBe(traceId);
  });
});

describe('AC-3: one correlation ID tells one booking story', () => {
  it('finds the booking in the logs, and only that booking', async () => {
    const id = booking.correlationId;
    expect(id).toBeTruthy();

    const gatewayLines = logLinesContaining('gateway', id);
    expect(gatewayLines.length).toBeGreaterThan(0);

    // Every matched line carries the ID, which is what makes the search exact.
    for (const line of gatewayLines) {
      expect(line).toContain(id);
    }

    // And a different booking's ID does not appear on those lines.
    const other = await call('/health/ready');
    const otherId = other.correlationId;
    expect(gatewayLines.some((line) => line.includes(otherId))).toBe(false);
  });

  it('carries a trace ID beside the correlation ID', () => {
    const traced = serviceLogs('gateway')
      .split('\n')
      .filter((line) => line.includes('"traceId"'));

    expect(traced.length).toBeGreaterThan(0);
    for (const line of traced.slice(0, 20)) {
      expect(line).toMatch(/"traceId":"[0-9a-f]{32}"/);
    }
  });
});

describe('AC-4: no personal data in telemetry', () => {
  /**
   * UUIDs, trace and span IDs and timestamps are identifiers the platform is
   * meant to log. Remove them before looking for a card number, or every
   * correlation ID reads as a PAN.
   */
  function scrub(text: string): string {
    return text
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        '<uuid>',
      )
      .replace(/"trace(?:p|I)[^"]*":"[^"]*"/gi, '<trace>')
      .replace(/\b[0-9a-f]{32}\b/gi, '<traceid>')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<time>');
  }

  /** Shapes that must never appear, once identifiers are removed. */
  const FORBIDDEN: [string, RegExp][] = [
    ['a 14-digit National ID', /\b\d{14}\b/],
    ['an Egyptian mobile number', /\b01[0-25]\d{8}\b/],
    ['a card number', /\b\d{13,19}\b/],
    ['a Stripe secret', /sk_(?:test|live)_[A-Za-z0-9]+/],
    ['a JWT', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ];

  it.each(APP_SERVICES)('keeps this traveller out of %s logs', (service) => {
    const logs = serviceLogs(service, '20m');
    // The exact values this run used: the strongest form of the rule.
    for (const [what, value] of Object.entries(traveller.secrets)) {
      expect(logs.includes(value), `${service} logs ${what}`).toBe(false);
    }
  });

  it.each(APP_SERVICES)('keeps %s logs free of PII shapes', (service) => {
    const lines = serviceLogs(service, '20m').split('\n').filter(Boolean);

    const offences: string[] = [];
    for (const line of lines) {
      const cleaned = scrub(line);
      for (const [what, pattern] of FORBIDDEN) {
        if (pattern.test(cleaned)) {
          offences.push(`${what}: ${cleaned.slice(0, 180)}`);
        }
      }
    }

    expect(offences).toEqual([]);
  });

  it('keeps span attributes and baggage free of personal data', async () => {
    const traces = await waitForTrace('the booking trace', () =>
      tracesByTag('gateway', {
        'booking.reference': booking.bookingReference,
      }),
    );

    const offences: string[] = [];
    for (const trace of traces) {
      for (const span of trace.spans) {
        for (const [key, value] of Object.entries(span.tags)) {
          const text = `${key}=${String(value)}`;
          for (const secret of Object.values(traveller.secrets)) {
            if (text.includes(secret)) {
              offences.push(`${span.service} ${span.operationName}: ${key}`);
            }
          }
          for (const [what, pattern] of FORBIDDEN) {
            if (pattern.test(scrub(text))) {
              offences.push(
                `${span.service} ${span.operationName} ${what}: ${text.slice(0, 160)}`,
              );
            }
          }
        }
      }
    }

    expect(offences).toEqual([]);
  });
});

describe('AC-5: a call without a deadline fails the build', () => {
  it('passes the audit for the code as it stands', () => {
    // The script exits nonzero on a missing deadline, which fails the build.
    const output = execFileSync('npx', ['tsx', 'scripts/check-deadlines.ts'], {
      encoding: 'utf8',
      timeout: 300_000,
      shell: process.platform === 'win32',
    });
    expect(output).toContain('gRPC deadline check passed');
  });
});

describe('AC-13: telemetry never blocks a booking', () => {
  it('books a trip with Jaeger stopped', async () => {
    compose('stop', 'jaeger');
    try {
      const other = await createTraveller();
      const held = await bookUpToHold(other);
      expect(held.bookingReference).toBeTruthy();
    } finally {
      compose('start', 'jaeger');
    }
  }, 600_000);
});
