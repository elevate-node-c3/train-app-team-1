import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@app/contracts';

import { TripDisruptionNotificationsService } from './trip-disruption-notifications.service.js';

/**
 * The read/count half of the service: what TA-113 added on top of TA-112's
 * inbox. The count is cached, so every mark must invalidate it.
 */
function serviceWith(options: {
  markedAll?: number;
  marked?: { notificationId: string; readAt: string } | null;
  counts?: number[];
}) {
  const counts = options.counts ?? [0];
  let call = 0;
  const unread = {
    current: vi.fn(async () => counts[Math.min(call++, counts.length - 1)]),
    invalidate: vi.fn(async () => {}),
  };
  const repo = {
    markAllRead: vi.fn(
      async (_accountId: string, _asOf: Date) => options.markedAll ?? 0,
    ),
    markRead: vi.fn(async () =>
      options.marked === undefined
        ? { notificationId: 'n1', readAt: '2026-12-02T10:00:00.000Z' }
        : options.marked,
    ),
    listInbox: vi.fn(async () => ({ items: [], nextCursor: '' })),
  };

  const service = new TripDisruptionNotificationsService(
    repo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    unread as never,
  );
  return { service, repo, unread };
}

describe('inbox reads and marks (TA-113)', () => {
  it('marks everything that existed when asked, then invalidates the count', async () => {
    const { service, repo, unread } = serviceWith({
      markedAll: 3,
      counts: [0],
    });

    const before = new Date();
    const result = await service.markAllRead('acc-1');
    const asOf = repo.markAllRead.mock.calls[0][1];

    expect(asOf.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(asOf.getTime()).toBeLessThanOrEqual(Date.now());
    expect(unread.invalidate).toHaveBeenCalledWith('acc-1');
    expect(result).toEqual({ unreadCount: 0 });
  });

  it('leaves a notification arriving in the same instant unread', async () => {
    // One row existed and was marked; one arrived after `asOf` and was not.
    const { service } = serviceWith({ markedAll: 1, counts: [1] });

    await expect(service.markAllRead('acc-1')).resolves.toEqual({
      unreadCount: 1,
    });
  });

  it('does not invalidate when there was nothing to mark', async () => {
    const { service, unread } = serviceWith({ markedAll: 0 });

    await service.markAllRead('acc-1');

    expect(unread.invalidate).not.toHaveBeenCalled();
  });

  it('invalidates after marking one read and reports the fresh count', async () => {
    const { service, unread } = serviceWith({ counts: [4] });

    const result = await service.markRead('acc-1', { notificationId: 'n1' });

    expect(unread.invalidate).toHaveBeenCalledWith('acc-1');
    expect(result).toEqual({
      notificationId: 'n1',
      readAt: '2026-12-02T10:00:00.000Z',
      unreadCount: 4,
    });
  });

  it("treats another account's notification as not found", async () => {
    const { service, unread } = serviceWith({ marked: null });

    await expect(
      service.markRead('acc-1', { notificationId: 'n1' }),
    ).rejects.toMatchObject({ code: ErrorCode.RESOURCE_NOT_FOUND });
    expect(unread.invalidate).not.toHaveBeenCalled();
  });

  it('serves the page count from the cache, not a second COUNT', async () => {
    const { service, repo, unread } = serviceWith({ counts: [7] });

    const page = await service.listInbox('acc-1', {
      limit: 10,
      cursor: '',
      language: 'en',
    });

    expect(page.unreadCount).toBe(7);
    expect(unread.current).toHaveBeenCalledWith('acc-1');
    // The repository is asked for rows only.
    expect(repo.listInbox).toHaveBeenCalledTimes(1);
  });

  it('refuses an unidentified caller on every read path', async () => {
    const { service } = serviceWith({});

    for (const call of [
      () => service.listInbox('', { limit: 10, cursor: '', language: 'en' }),
      () => service.getUnreadCount(''),
      () => service.markRead('', { notificationId: 'n1' }),
      () => service.markAllRead(''),
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: ErrorCode.UNAUTHORIZED,
      });
    }
  });
});
