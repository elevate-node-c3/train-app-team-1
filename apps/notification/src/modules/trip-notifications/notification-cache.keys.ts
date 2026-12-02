/** Every cache key needs an owner, a jittered TTL, and an invalidation trigger. */

/**
 * Owner: `UnreadCountService`.
 * Invalidation triggers: a new inbox entry, mark one read, mark all read.
 * The TTL is only a backstop for a missed invalidation, not the mechanism.
 */
export const UNREAD_COUNT_TTL_SECONDS = 300;
export const UNREAD_COUNT_TTL_JITTER_FRACTION = 0.1;

/**
 * Per account, never shared (§2.3 rule 6). The generation counter carries no
 * TTL: like catalog's stations generation, it is the one key whose eviction
 * costs correctness rather than a miss.
 */
export function unreadGenerationKey(accountId: string): string {
  return `notification:unread-gen:v1:${accountId}`;
}

export function unreadCountKey(
  accountId: string,
  generation: number,
): string {
  return `notification:unread:v1:${accountId}:g${generation}`;
}
