import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EVENTS_EXCHANGE } from '@app/messaging';
import { documented } from '../../scripts/check-event-catalogue.js';
import {
  FULL_STACK,
  composeUpBuild,
  liveBindings,
  waitFor,
  waitForGateway,
  type QueueBinding,
} from './support/stack.js';

/**
 * TA-117 AC-12, the half a static check cannot answer.
 *
 * `npm run check:catalogue:events` compares the catalogue with the source: a
 * published event that is undocumented fails, and so does a documented
 * consumer that no module registers. What it cannot see is whether a
 * registered consumer ever reached the broker. A subscription behind a feature
 * flag, in a module nobody imports, or in a service that crashed on boot still
 * reads as present in the source and binds nothing at all — and an event with
 * no binding is silently dropped by the exchange.
 *
 * So this asserts the same table against the bindings the running broker
 * holds. Consumers own queues named `<service>.<what>`, which is what maps a
 * binding back to the service the catalogue names.
 */

const CATALOGUE = readFileSync('docs/event-catalogue.md', 'utf8');

/** Topic matching, so a `#` or `*` binding counts for the keys it covers. */
function covers(bindingKey: string, routingKey: string): boolean {
  const match = (binding: string[], routing: string[]): boolean => {
    if (binding.length === 0) return routing.length === 0;
    if (binding[0] === '#') {
      return (
        match(binding.slice(1), routing) ||
        (routing.length > 0 && match(binding, routing.slice(1)))
      );
    }
    return (
      routing.length > 0 &&
      (binding[0] === '*' || binding[0] === routing[0]) &&
      match(binding.slice(1), routing.slice(1))
    );
  };

  return match(bindingKey.split('.'), routingKey.split('.'));
}

/** Queues are named `<service>.<what>`, which is the only link back. */
function serviceOf(binding: QueueBinding): string {
  return binding.destination.split('.')[0];
}

/** Documented consumers with no binding that would deliver to them. */
function unboundConsumers(bindings: readonly QueueBinding[]): string[] {
  const queues = bindings.filter(
    (binding) =>
      binding.source === EVENTS_EXCHANGE && binding.destination_type === 'queue',
  );

  const missing: string[] = [];
  for (const row of documented(CATALOGUE)) {
    for (const consumer of row.consumers) {
      const bound = queues.some(
        (binding) =>
          serviceOf(binding) === consumer &&
          covers(binding.routing_key, row.event),
      );
      if (!bound) missing.push(`${row.event} -> ${consumer}`);
    }
  }
  return missing;
}

describe('the event catalogue matches the running broker (TA-117 AC-12)', () => {
  let bindings: QueueBinding[] = [];

  beforeAll(async () => {
    composeUpBuild(FULL_STACK);
    await waitForGateway();

    /**
     * Each service declares its own queues as it boots, and a ready gateway
     * says nothing about the other six. Reading the bindings once right here
     * caught the broker mid-way through and reported 27 of 40 consumers as
     * unbound — so wait for the set to settle instead.
     *
     * The wait is not the assertion: the last snapshot is kept either way, so
     * a consumer that never binds still produces a readable list below rather
     * than an opaque timeout here.
     */
    await waitFor(
      'every documented consumer to bind its queue',
      async () => {
        bindings = await liveBindings();
        return unboundConsumers(bindings).length === 0;
      },
      180_000,
      2_000,
    ).catch(() => undefined);
  }, 600_000);

  it('finds the events exchange', () => {
    expect(bindings.some((binding) => binding.source === EVENTS_EXCHANGE)).toBe(
      true,
    );
  });

  it('has a live queue binding for every consumer the catalogue names', () => {
    expect(
      unboundConsumers(bindings),
      'the catalogue names consumers that nothing is bound for, so these events are dropped by the exchange',
    ).toEqual([]);
  });

  /**
   * The other direction: a queue bound to the exchange that the catalogue does
   * not mention is a consumer nobody documented, which is how a second service
   * starts quietly competing for an event.
   */
  it('documents every queue bound to the events exchange', () => {
    const rows = documented(CATALOGUE);
    const undocumented = bindings
      .filter(
        (binding) =>
          binding.source === EVENTS_EXCHANGE &&
          binding.destination_type === 'queue' &&
          // The e2e and integration tiers bind their own capture queues.
          !binding.destination.includes('capture') &&
          !binding.destination.startsWith('test.'),
      )
      .filter(
        (binding) =>
          !rows.some(
            (row) =>
              covers(binding.routing_key, row.event) &&
              row.consumers.includes(serviceOf(binding)),
          ),
      )
      .map((binding) => `${binding.destination} <- ${binding.routing_key}`);

    expect(
      undocumented,
      'these queues are bound to real events and the catalogue does not list them',
    ).toEqual([]);
  });
});
