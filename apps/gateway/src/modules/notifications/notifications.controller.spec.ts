import { ACCESS_LEVEL_KEY, STAFF_ROLE_KEY } from '@app/common';
import { describe, expect, it, vi } from 'vitest';

import { NotificationsController } from './notifications.controller.js';

describe('NotificationsController', () => {
  it('marks all routes as traveller-accessible', () => {
    for (const method of ['list', 'unreadCount', 'markRead'] as const) {
      const fn = NotificationsController.prototype[method];
      expect(Reflect.getMetadata(ACCESS_LEVEL_KEY, fn)).toBe('traveller');
      expect(Reflect.getMetadata(STAFF_ROLE_KEY, fn)).toBeUndefined();
    }
  });

  it('parses notification metadataJson when listing inbox entries', async () => {
    const client = {
      listNotifications: vi.fn().mockResolvedValue({
        items: [
          {
            id: 'n-1',
            kind: 'TRIP_CANCELLED',
            title: 'Train 916 cancelled',
            body: 'Full refund issued',
            metadataJson: JSON.stringify({ tripId: 't-1' }),
            read: false,
            readAt: '',
            createdAt: '2026-10-27T08:00:00Z',
          },
        ],
        unreadCount: 1,
        nextCursor: '',
      }),
    };
    const controller = new NotificationsController(client as never);
    const result = await controller.list({ limit: 10 }, 'en');

    expect(result.unreadCount).toBe(1);
    expect(result.nextCursor).toBeNull();
    expect(result.items[0].metadata).toEqual({ tripId: 't-1' });
  });
});

