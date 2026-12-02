import { Injectable, Optional } from '@nestjs/common';
import { RedisClientService } from './redis-client.service.js';

export const CACHE_FAMILIES = [
  'search',
  'trip-stops',
  'stations',
  'availability',
  'unread-count',
] as const;

export type CacheFamily = (typeof CACHE_FAMILIES)[number];

export interface FamilyStats {
  hits: number;
  misses: number;
  total: number;
  hitRate: number;
}

export type MetricsSnapshot = Record<CacheFamily, FamilyStats> & {
  overall: FamilyStats;
};

const HITS_KEY = 'cache:metrics:v1:hits';
const MISSES_KEY = 'cache:metrics:v1:misses';

function zeroed(): Record<CacheFamily, number> {
  return Object.fromEntries(
    CACHE_FAMILIES.map((family) => [family, 0]),
  ) as Record<CacheFamily, number>;
}

function stats(hits: number, misses: number): FamilyStats {
  const total = hits + misses;
  const hitRate = total === 0 ? 0 : Math.round((hits / total) * 10000) / 10000;
  return { hits, misses, total, hitRate };
}

/** Per-family stats plus their sum, from whichever source holds the counts. */
function buildSnapshot(
  statsFor: (family: CacheFamily) => FamilyStats,
): MetricsSnapshot {
  let totalHits = 0;
  let totalMisses = 0;
  const families = {} as Record<CacheFamily, FamilyStats>;

  for (const family of CACHE_FAMILIES) {
    const familyStats = statsFor(family);
    families[family] = familyStats;
    totalHits += familyStats.hits;
    totalMisses += familyStats.misses;
  }

  return { ...families, overall: stats(totalHits, totalMisses) };
}

/**
 * Thread-safe local hit/miss counts per key family, with Redis aggregation
 * across instances when available.
 */
@Injectable()
export class CacheMetrics {
  private readonly hits: Record<CacheFamily, number> = zeroed();

  private readonly misses: Record<CacheFamily, number> = zeroed();

  constructor(@Optional() private readonly redis?: RedisClientService) {}

  recordHit(family: CacheFamily): void {
    this.hits[family] = (this.hits[family] ?? 0) + 1;
    if (this.redis?.isAvailable()) {
      this.redis.getClient()?.hincrby(HITS_KEY, family, 1).catch(() => {});
    }
  }

  recordMiss(family: CacheFamily): void {
    this.misses[family] = (this.misses[family] ?? 0) + 1;
    if (this.redis?.isAvailable()) {
      this.redis.getClient()?.hincrby(MISSES_KEY, family, 1).catch(() => {});
    }
  }

  getFamilyStats(family: CacheFamily): FamilyStats {
    return stats(this.hits[family] ?? 0, this.misses[family] ?? 0);
  }

  getSnapshot(): MetricsSnapshot {
    return buildSnapshot((family) => this.getFamilyStats(family));
  }

  async getSnapshotAsync(): Promise<MetricsSnapshot> {
    if (this.redis?.isAvailable()) {
      try {
        const client = this.redis.getClient();
        if (client) {
          const [hitsRaw, missesRaw] = await Promise.all([
            client.hgetall(HITS_KEY),
            client.hgetall(MISSES_KEY),
          ]);
          if (
            hitsRaw &&
            missesRaw &&
            (Object.keys(hitsRaw).length > 0 ||
              Object.keys(missesRaw).length > 0)
          ) {
            return buildSnapshot((family) => {
              const hits = parseInt(hitsRaw[family] || '0', 10) || 0;
              const misses = parseInt(missesRaw[family] || '0', 10) || 0;
              return stats(hits, misses);
            });
          }
        }
      } catch {
        // Redis failures fall back to local counts.
      }
    }
    return this.getSnapshot();
  }

  reset(): void {
    for (const key of Object.keys(this.hits) as CacheFamily[]) {
      this.hits[key] = 0;
      this.misses[key] = 0;
    }
    if (this.redis?.isAvailable()) {
      this.redis
        .getClient()
        ?.del(HITS_KEY, MISSES_KEY)
        .catch(() => {});
    }
  }
}
