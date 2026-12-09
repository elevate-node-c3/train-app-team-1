/**
 * Checks `docs/event-catalogue.md` against the events the code really
 * publishes and consumes (TA-117).
 *
 *   npm run check:catalogue:events
 *
 * A documented catalogue nobody verifies is worse than none, because it is
 * believed. So the table is compared with the source on both sides: an event
 * published but undocumented fails, and so does a consumer the table claims
 * that no module registers.
 *
 * How each side is found:
 *
 * - A **publisher** writes `type: <SOME>_EVENT_TYPE` into an envelope. The
 *   service is the directory the file sits in, which is also what the
 *   envelope's own `producer` field says.
 * - A **consumer** registers `eventType: <SOME>_EVENT_TYPE` in an
 *   `EventSubscription`, the one place a queue is bound.
 *
 * Identifiers are resolved by importing the contracts, not by parsing them, so
 * a renamed constant is a resolution failure rather than a silent miss.
 *
 * This half needs no stack, so it runs on every build. The half it cannot
 * answer — whether a registered consumer actually reached the broker — is
 * `test/e2e/event-catalogue-bindings.e2e-spec.ts`, which reads the live
 * bindings and uses `documented()` from here to read the same table.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const CATALOGUE = join(ROOT, 'docs/event-catalogue.md');

/** Where a published event's service name comes from, by directory. */
const SCANNED: ReadonlyArray<{ dir: string; service: string }> = [
  { dir: 'apps/gateway/src', service: 'gateway' },
  { dir: 'apps/identity/src', service: 'identity' },
  { dir: 'apps/catalog/src', service: 'catalog' },
  { dir: 'apps/inventory/src', service: 'inventory' },
  { dir: 'apps/booking/src', service: 'booking' },
  { dir: 'apps/payment/src', service: 'payment' },
  { dir: 'apps/notification/src', service: 'notification' },
  // The dead-letter replay envelope belongs to the platform, not a service.
  { dir: 'libs/messaging/src', service: 'platform' },
];

export interface Flow {
  /** Routing key, e.g. `identity.verification-code.issued`. */
  event: string;
  producers: Set<string>;
  consumers: Set<string>;
}

export interface Finding {
  code:
    | 'undocumented-event'
    | 'documented-but-absent'
    | 'producer-mismatch'
    | 'consumer-mismatch'
    | 'unresolved-constant';
  event: string;
  detail: string;
}

function sourceFiles(dir: string): string[] {
  const absolute = join(ROOT, dir);
  const found: string[] = [];

  const walk = (path: string): void => {
    for (const entry of readdirSync(path)) {
      const child = join(path, entry);
      if (statSync(child).isDirectory()) {
        walk(child);
        continue;
      }
      if (!entry.endsWith('.ts')) continue;
      if (entry.endsWith('.spec.ts') || entry.endsWith('.int-spec.ts'))
        continue;
      found.push(child);
    }
  };

  walk(absolute);
  return found;
}

/** Every exported event-type constant, by the name the source refers to. */
export async function eventConstants(): Promise<Map<string, string>> {
  const contracts = (await import('../libs/contracts/src/index.js')) as Record<
    string,
    unknown
  >;
  const byName = new Map<string, string>();

  for (const [name, value] of Object.entries(contracts)) {
    if (name.endsWith('_EVENT_TYPE') && typeof value === 'string') {
      byName.set(name, value);
    }
  }

  const types = contracts.EVENT_TYPES as Record<string, string> | undefined;
  for (const [key, value] of Object.entries(types ?? {})) {
    // Both `EVENT_TYPES.tripPublished` and a bare alias resolve this way.
    byName.set(`EVENT_TYPES.${key}`, value);
  }

  return byName;
}

/**
 * An envelope builder names the service in `producer`, which is the one place
 * a publisher is stated outright. Everything the file refers to is published
 * by it — inventory picks its hold event from a reason-to-type map
 * (`type: EVENT_TYPE_BY_REASON[reason]`), so no `type:` ever names the
 * constant and three hold events first came back with no producer at all.
 */
const DECLARES_PRODUCER = /producer:\s*'(\w+)'/;
const EVENT_CONSTANT = /\b([A-Z][A-Z0-9_]*_EVENT_TYPE)\b/g;

const PUBLISHES = /(?:^|[^\w.])type:\s*(EVENT_TYPES\.\w+|[A-Z][A-Z0-9_]*)/g;
const CONSUMES = /(?:^|[^\w.])eventType:\s*(EVENT_TYPES\.\w+|[A-Z][A-Z0-9_]*)/g;
/**
 * Several consumers build their subscriptions from a map of event to queue
 * (`{ [HOLD_HELD_EVENT_TYPE]: 'booking.hold-lifecycle.held' }`) and spread it
 * with `Object.entries`. The event is the computed key, so `eventType:` alone
 * misses every one of them — which is how four hold events and
 * `payment.charge.succeeded` first came back with no consumer at all.
 */
const CONSUMES_VIA_QUEUE_MAP =
  /\[(EVENT_TYPES\.\w+|[A-Z][A-Z0-9_]*)\]:\s*['"]/g;
/**
 * And catalog's cache invalidation maps an array of `[event, queue]` pairs,
 * building the subscription with shorthand properties:
 *
 *   ...[[HOLD_HELD_EVENT_TYPE, CATALOG_HOLD_HELD_QUEUE], …]
 *     .map(([eventType, queueName]) => ({ eventType, queueName, … }))
 *
 * So the text `eventType:` never appears next to a constant, and both patterns
 * above miss all four of catalog's hold consumers — this check reported "every
 * consumer matches the code" while the catalogue credited them to booking
 * alone. The live-binding e2e spec is what caught it.
 */
const CONSUMES_VIA_QUEUE_PAIR =
  /\[\s*(EVENT_TYPES\.\w+|[A-Z][A-Z0-9_]*_EVENT_TYPE)\s*,\s*[A-Z][A-Z0-9_]*\s*\]/g;

export function scan(constants: Map<string, string>): {
  flows: Map<string, Flow>;
  findings: Finding[];
} {
  const flows = new Map<string, Flow>();
  const findings: Finding[] = [];

  const flowFor = (event: string): Flow => {
    const existing = flows.get(event);
    if (existing) return existing;
    const created: Flow = {
      event,
      producers: new Set(),
      consumers: new Set(),
    };
    flows.set(event, created);
    return created;
  };

  for (const { dir, service } of SCANNED) {
    for (const file of sourceFiles(dir)) {
      const text = readFileSync(file, 'utf8');

      const declared = DECLARES_PRODUCER.exec(text);
      if (declared) {
        EVENT_CONSTANT.lastIndex = 0;
        let constant: RegExpExecArray | null;
        while ((constant = EVENT_CONSTANT.exec(text)) !== null) {
          const event = constants.get(constant[1]);
          if (event) flowFor(event).producers.add(declared[1]);
        }
      }

      for (const [pattern, side] of [
        [PUBLISHES, 'producers'],
        [CONSUMES, 'consumers'],
        [CONSUMES_VIA_QUEUE_MAP, 'consumers'],
        [CONSUMES_VIA_QUEUE_PAIR, 'consumers'],
      ] as const) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(text)) !== null) {
          const name = match[1];
          const event = constants.get(name);
          // A `type:` naming something that is not an event is not a finding;
          // a name that *looks* like an event constant and resolves to nothing
          // is, because that is how a rename goes unnoticed.
          if (!event) {
            if (
              name.endsWith('_EVENT_TYPE') ||
              name.startsWith('EVENT_TYPES.')
            ) {
              findings.push({
                code: 'unresolved-constant',
                event: name,
                detail: `${posix.join(...relative(ROOT, file).split(/[\\/]/))} refers to ${name}, which the contracts do not export`,
              });
            }
            continue;
          }
          flowFor(event)[side].add(service);
        }
      }
    }
  }

  return { flows, findings };
}

export interface DocumentedRow {
  event: string;
  producer: string;
  consumers: string[];
}

/** Reads the one table in the catalogue; `-` means nobody. */
export function documented(markdown: string): DocumentedRow[] {
  const rows: DocumentedRow[] = [];

  for (const line of markdown.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const [event, producer, consumers] = cells;
    if (!event || event === 'Event' || /^-+$/.test(event)) continue;
    rows.push({
      event: event.replace(/`/g, ''),
      producer: producer.replace(/`/g, ''),
      consumers:
        consumers === '-' || consumers === ''
          ? []
          : consumers
              .split(',')
              .map((name) => name.replace(/`/g, '').trim())
              .filter(Boolean),
    });
  }

  return rows;
}

export function audit(
  flows: Map<string, Flow>,
  rows: readonly DocumentedRow[],
): Finding[] {
  const findings: Finding[] = [];
  const byEvent = new Map(rows.map((row) => [row.event, row]));

  for (const flow of flows.values()) {
    const row = byEvent.get(flow.event);
    if (!row) {
      findings.push({
        code: 'undocumented-event',
        event: flow.event,
        detail: `published by ${[...flow.producers].join(', ') || 'nobody'} and consumed by ${[...flow.consumers].join(', ') || 'nobody'}, but the catalogue does not list it`,
      });
      continue;
    }

    const producers = [...flow.producers].sort();
    if (producers.length > 0 && !producers.includes(row.producer)) {
      findings.push({
        code: 'producer-mismatch',
        event: flow.event,
        detail: `the catalogue says ${row.producer} publishes it; the code says ${producers.join(', ')}`,
      });
    }

    const consumers = [...flow.consumers].sort();
    const claimed = [...row.consumers].sort();
    if (consumers.join(',') !== claimed.join(',')) {
      findings.push({
        code: 'consumer-mismatch',
        event: flow.event,
        detail: `the catalogue says ${claimed.join(', ') || 'nobody'} consumes it; the code says ${consumers.join(', ') || 'nobody'}`,
      });
    }
  }

  for (const row of rows) {
    if (flows.has(row.event)) continue;
    // A row with no producer and no consumer is the catalogue saying so: the
    // routing key is declared in the contracts and nothing is wired to it
    // yet. Listing it is how that stays visible instead of being discovered
    // by someone who assumes a declared event is a working one.
    if (row.producer === '-' && row.consumers.length === 0) continue;
    findings.push({
      code: 'documented-but-absent',
      event: row.event,
      detail: 'the catalogue lists it, but no module publishes or consumes it',
    });
  }

  return findings;
}

async function main(): Promise<void> {
  const constants = await eventConstants();
  const { flows, findings: scanFindings } = scan(constants);

  if (process.argv.includes('--print')) {
    const rows = [...flows.values()]
      .sort((a, b) => a.event.localeCompare(b.event))
      .map((flow) => ({
        event: flow.event,
        producer: [...flow.producers].sort().join(', ') || '-',
        consumers: [...flow.consumers].sort().join(', ') || '-',
      }));
    for (const row of rows) {
      console.log(`| \`${row.event}\` | ${row.producer} | ${row.consumers} | `);
    }
    return;
  }

  const findings = [
    ...scanFindings,
    ...audit(flows, documented(readFileSync(CATALOGUE, 'utf8'))),
  ];

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.code}: ${finding.event}\n  ${finding.detail}`);
    }
    console.error(
      `\nevent catalogue check failed: ${findings.length} finding(s) across ${flows.size} events`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `event catalogue check passed: ${flows.size} events, every producer and consumer matches the code.`,
  );
}

main().catch((error: unknown) => {
  console.error(
    `event catalogue check: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
