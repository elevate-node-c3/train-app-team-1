/**
 * Reads the cache hit rate the search load run produced (§2.3 rule 8).
 *
 * The counters already exist: every cache-aside read records a hit or a miss
 * in Redis under `cache:metrics:v1:*`, shared across instances. So there is
 * nothing to instrument — reset before the run, read after it.
 *
 * Database load is not measured separately. Catalog reads search results
 * through the cache only, so one miss is one search query: the miss count
 * below *is* the database load the run caused.
 */
import { CacheMetrics } from '../libs/common/src/cache/cache-metrics.js';
import { RedisClientService } from '../libs/common/src/cache/redis-client.service.js';

const RESET = process.argv.includes('--reset');

process.env.REDIS_URL ??= `redis://127.0.0.1:${process.env.REDIS_HOST_PORT ?? '16379'}`;

async function main(): Promise<void> {
  const redis = new RedisClientService();
  await redis.onModuleInit();

  try {
    if (!redis.isAvailable()) {
      // The Redis-stopped rerun is a real scenario, not a failure to report.
      console.log(
        `cache: Redis is unreachable at ${process.env.REDIS_URL}; ` +
          'every search went to the database (hit rate 0%)',
      );
      return;
    }

    const metrics = new CacheMetrics(redis);

    if (RESET) {
      metrics.reset();
      console.log('cache: counters reset; start the search load run now');
      return;
    }

    const snapshot = await metrics.getSnapshotAsync();
    const rows = Object.entries(snapshot).map(([family, stats]) => ({
      family,
      hits: stats.hits,
      misses: stats.misses,
      total: stats.total,
      hitRate: `${(stats.hitRate * 100).toFixed(2)}%`,
    }));
    console.table(rows);

    if (snapshot.overall.total === 0) {
      console.error(
        'cache: no reads recorded; reset the counters and run load:search first',
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      `cache: search hit rate ${(snapshot.search.hitRate * 100).toFixed(2)}% ` +
        `over ${snapshot.search.total} reads (${snapshot.search.misses} database queries)`,
    );
  } finally {
    await redis.onModuleDestroy();
  }
}

main().catch((error: unknown) => {
  console.error(
    `cache: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
