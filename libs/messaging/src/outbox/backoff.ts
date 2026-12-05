/** Short, capped retries drain quickly after recovery; attemptCount already includes the failure. */
export const RELAY_BACKOFF_BASE_MS = 250;
export const RELAY_BACKOFF_MAX_MS = 5000;

/**
 * Jitter is subtracted, never added: the ceiling below is what the delivery
 * budget in retry-budget.ts is sized against, so a jittered delay must never
 * exceed it.
 */
export const RELAY_BACKOFF_JITTER_FRACTION = 0.5;

/** The un-jittered delay for an attempt, and the most it can ever wait. */
export function relayBackoffCeilingMs(attemptCount: number): number {
  const exponent = Math.max(0, attemptCount - 1);
  return Math.min(RELAY_BACKOFF_BASE_MS * 2 ** exponent, RELAY_BACKOFF_MAX_MS);
}

/**
 * Exponential with jitter, so relays whose rows failed on the same tick do not
 * all come back at the same instant and fail together again.
 */
export function relayBackoffMs(
  attemptCount: number,
  random: () => number = Math.random,
): number {
  const ceiling = relayBackoffCeilingMs(attemptCount);
  const kept = 1 - RELAY_BACKOFF_JITTER_FRACTION * random();
  return Math.max(1, Math.round(ceiling * kept));
}
