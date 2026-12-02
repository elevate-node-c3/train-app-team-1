import { describe, expect, it, vi } from 'vitest';
import type { CacheAsideService, RedisClientService } from '@app/common';

import type { NotificationInboxRepository } from '../notification-inbox.repository.js';
import { UnreadCountService } from './unread-count.service.js';
import {
  unreadCountKey,
  unreadGenerationKey,
} from '../notification-cache.keys.js';

const ACCOUNT = '11111111-1111-1111-1111-111111111111';

/** A cache that stores generations and rebuilt counts the way Redis would. */
function fakeCache(available = true) {
  const store = new Map<string, unknown>();
  const rebuilds: string[] = [];

  const cache = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    increment: vi.fn(async (key: string) => {
      if (!available) return null;
      const next = ((store.get(key) as number | undefined) ?? 0) + 1;
      store.set(key, next);
      return next;
    }),
    getOrRebuild: vi.fn(
      async (
        key: string,
        _family: string,
        loader: () => Promise<number>,
      ) => {
        if (store.has(key)) return store.get(key) as number;
        rebuilds.push(key);
        const value = await loader();
        store.set(key, value);
        return value;
      },
    ),
  } as unknown as CacheAsideService;

  const redis = {
    isAvailable: () => available,
  } as unknown as RedisClientService;

  return { cache, redis, store, rebuilds };
}

function fakeRepository(count = 0) {
  const getUnreadCount = vi.fn(async () => count);
  return {
    repository: { getUnreadCount } as unknown as NotificationInboxRepository,
    getUnreadCount,
  };
}

describe('UnreadCountService', () => {
  it('serves the second read from the cache', async () => {
    const { cache, redis, rebuilds } = fakeCache();
    const { repository, getUnreadCount } = fakeRepository(3);
    const service = new UnreadCountService(cache, redis, repository);

    expect(await service.current(ACCOUNT)).toBe(3);
    expect(await service.current(ACCOUNT)).toBe(3);

    expect(getUnreadCount).toHaveBeenCalledTimes(1);
    expect(rebuilds).toEqual([unreadCountKey(ACCOUNT, 1)]);
  });

  it('moves readers to a new key on the first invalidation', async () => {
    const { cache, redis, store, rebuilds } = fakeCache();
    const { repository } = fakeRepository(1);
    const service = new UnreadCountService(cache, redis, repository);

    await service.current(ACCOUNT);
    await service.invalidate(ACCOUNT);

    // INCR lands a missing key on 1, which is the default generation, so the
    // first invalidation has to move it to 2 or the old key stays live.
    expect(store.get(unreadGenerationKey(ACCOUNT))).toBe(2);

    await service.current(ACCOUNT);
    expect(rebuilds).toEqual([
      unreadCountKey(ACCOUNT, 1),
      unreadCountKey(ACCOUNT, 2),
    ]);
  });

  it('does not leave a stale rebuild reachable', async () => {
    const { cache, redis, store } = fakeCache();
    let unread = 4;
    const repository = {
      getUnreadCount: vi.fn(async () => unread),
    } as unknown as NotificationInboxRepository;
    const service = new UnreadCountService(cache, redis, repository);

    // A read caches 4 under generation 1.
    expect(await service.current(ACCOUNT)).toBe(4);

    // An entry arrives and is invalidated.
    unread = 5;
    await service.invalidate(ACCOUNT);

    // The pre-write value is still in Redis under the old key, unreachable.
    expect(store.get(unreadCountKey(ACCOUNT, 1))).toBe(4);
    expect(await service.current(ACCOUNT)).toBe(5);
  });

  it('counts from the database when Redis is down', async () => {
    const { cache, redis } = fakeCache(false);
    const { repository, getUnreadCount } = fakeRepository(7);
    const service = new UnreadCountService(cache, redis, repository);

    expect(await service.current(ACCOUNT)).toBe(7);
    expect(await service.current(ACCOUNT)).toBe(7);

    expect(getUnreadCount).toHaveBeenCalledTimes(2);
    expect(cache.getOrRebuild).not.toHaveBeenCalled();
  });

  it('invalidating without Redis is a no-op, not a failure', async () => {
    const { cache, redis } = fakeCache(false);
    const { repository } = fakeRepository(0);
    const service = new UnreadCountService(cache, redis, repository);

    await expect(service.invalidate(ACCOUNT)).resolves.toBeUndefined();
    // Not even attempted: with no Redis there is nothing cached to invalidate,
    // and reads are already counting from the database.
    expect(cache.increment).not.toHaveBeenCalled();
  });
});
