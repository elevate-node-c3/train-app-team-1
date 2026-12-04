function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const RECONCILE_ADVISORY_LOCK_ID = 420103;
export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

export const RECONCILE_RECENT_INTERVAL_MS = positiveInt(
  process.env.RECONCILE_RECENT_INTERVAL_MS,
  300_000,
);

export const RECONCILE_RECENT_WINDOW_SECONDS = positiveInt(
  process.env.RECONCILE_RECENT_WINDOW_SECONDS,
  7_200,
);

export const RECONCILE_DAILY_INTERVAL_MS = positiveInt(
  process.env.RECONCILE_DAILY_INTERVAL_MS,
  86_400_000,
);

export const RECONCILE_DAILY_WINDOW_SECONDS = positiveInt(
  process.env.RECONCILE_DAILY_WINDOW_SECONDS,
  172_800,
);

export const RECONCILE_GRACE_SECONDS = positiveInt(
  process.env.RECONCILE_GRACE_SECONDS,
  60,
);

export function reconcileEnabled(): boolean {
  return process.env.RECONCILE_ENABLED !== 'false';
}

export function bookingGrpcUrl(): string {
  return process.env.BOOKING_GRPC_URL?.trim() || 'booking:50051';
}
