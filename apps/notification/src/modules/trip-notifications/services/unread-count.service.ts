import { Injectable, Logger } from '@nestjs/common';
import {
  CacheAsideService,
  RedisClientService,
  jitteredTtlSeconds,
} from '@app/common';

import { NotificationInboxRepository } from '../notification-inbox.repository.js';
import {
  UNREAD_COUNT_TTL_JITTER_FRACTION,
  UNREAD_COUNT_TTL_SECONDS,
  unreadCountKey,
  unreadGenerationKey,
} from '../notification-cache.keys.js';

/**
 * The unread count, read on nearly every screen (the Home badge) and again on
 * every inbox page, so it is cached per account instead of counting rows each
 * time.
 *
 * Invalidation bumps a generation counter rather than deleting the entry. A
 * delete would let a rebuild that started before a write land afterwards and
 * cache the pre-write count for the whole TTL; a generation bump moves readers
 * to a new key, so the stale rebuild writes somewhere nobody reads again.
 * Incrementing the cached number instead was rejected: a count that drifts
 * from the database is wrong silently, and this one must never be.
 */
@Injectable()
export class UnreadCountService {
  private readonly logger = new Logger(UnreadCountService.name);

  constructor(
    private readonly cache: CacheAsideService,
    private readonly redis: RedisClientService,
    private readonly inbox: NotificationInboxRepository,
  ) {}

  async current(accountId: string): Promise<number> {
    const generation = await this.generation(accountId);
    if (generation === null) {
      // Redis down means slower, not wrong (§2.3 rule 7).
      return this.inbox.getUnreadCount(accountId);
    }

    return this.cache.getOrRebuild(
      unreadCountKey(accountId, generation),
      'unread-count',
      () => this.inbox.getUnreadCount(accountId),
      jitteredTtlSeconds(
        UNREAD_COUNT_TTL_SECONDS,
        UNREAD_COUNT_TTL_JITTER_FRACTION,
      ),
      { isValid: (value): value is number => typeof value === 'number' },
    );
  }

  /**
   * Must run after the write commits, never inside its transaction: an
   * invalidation that races the commit caches the pre-write count.
   */
  async invalidate(accountId: string): Promise<void> {
    // Guarded like `current`: with no Redis there is nothing cached to
    // invalidate, and reads are already counting from the database.
    if (!this.redis.isAvailable()) return;

    const key = unreadGenerationKey(accountId);
    const generation = await this.cache.increment(key);

    if (generation === null) {
      // Redis dropped between the check and the write; reads fall back too.
      return;
    }

    // INCR starts a missing key at 1, which is also the default generation;
    // the first invalidation has to move it off 1 (as catalog's route version does).
    if (generation === 1) {
      await this.cache.increment(key);
    }
  }

  /** Null when Redis is unavailable, so the caller counts from the database. */
  private async generation(accountId: string): Promise<number | null> {
    if (!this.redis.isAvailable()) {
      this.logger.debug('Unread count cache degraded: Redis unavailable');
      return null;
    }
    const stored = await this.cache.get<number>(
      unreadGenerationKey(accountId),
    );
    return typeof stored === 'number' ? stored : 1;
  }
}
