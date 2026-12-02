/** Jitter stays within base * (1 +/- fraction), so keys never expire in step. */
export function jitteredTtlSeconds(
  base: number,
  fraction = 0.1,
  random: () => number = Math.random,
): number {
  const offset = (random() * 2 - 1) * fraction;
  return Math.max(1, Math.round(base * (1 + offset)));
}
