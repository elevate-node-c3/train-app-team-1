import { describe, expect, it } from 'vitest';

import type { EventHandlerPort } from '@app/messaging/consumer/event-handler.port.js';

import {
  CATALOG_INVALIDATION_QUEUES,
  createCatalogInvalidationSubscriptions,
} from './invalidation.module.js';

const handler = {
  handle: async () => ({ status: 'handled' as const }),
} satisfies EventHandlerPort;

describe('catalog invalidation subscriptions', () => {
  const subscriptions = createCatalogInvalidationSubscriptions(handler);

  it('gives every event type its own queue', () => {
    // Shared queues deliver events to mismatched subscriptions, which dead-letter them.
    const queues = subscriptions.map((s) => s.queueName);

    expect(new Set(queues).size).toBe(subscriptions.length);
    expect(queues.sort()).toEqual([...CATALOG_INVALIDATION_QUEUES].sort());
  });

  it('subscribes to catalog changes and every MT-02 hold lifecycle event', () => {
    expect(subscriptions.map((s) => s.eventType).sort()).toEqual([
      'catalog.fare.changed',
      'catalog.station.changed',
      'catalog.timetable.published',
      'catalog.trip.cancelled',
      'catalog.trip.delayed',
      'inventory.hold.expired',
      'inventory.hold.extended',
      'inventory.hold.held',
      'inventory.hold.released',
      'inventory.seat.availability-changed',
      'inventory.trip.seats-closed',
    ]);
  });

  it('names each queue after the event it carries', () => {
    for (const subscription of subscriptions) {
      const tail = subscription.eventType.split('.').slice(1).join('-');

      expect(subscription.queueName).toBe(`catalog.invalidation.${tail}`);
    }
  });

  it('pins a version on every subscription', () => {
    // An unversioned subscription would accept a payload shape it cannot read.
    for (const subscription of subscriptions) {
      expect(Number.isInteger(subscription.version)).toBe(true);
      expect(subscription.version).toBeGreaterThan(0);
    }
  });

  it('routes every queue to the one handler', () => {
    for (const subscription of subscriptions) {
      expect(subscription.handler).toBe(handler);
    }
  });
});
