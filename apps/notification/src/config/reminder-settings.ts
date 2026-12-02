export interface ReminderDispatchSettings {
  enabled: boolean;
  pollIntervalMs: number;
}

const DEFAULT_POLL_INTERVAL_MS = 60_000;

/**
 * A reminder is due to the minute, not the second, so a one-minute poll is
 * accurate enough and keeps the query cheap. Disabled in tests, which drive
 * `runOnce` directly.
 */
export function reminderDispatchSettings(): ReminderDispatchSettings {
  const interval = Number(process.env.REMINDER_POLL_INTERVAL_MS);

  return {
    enabled: process.env.REMINDER_DISPATCH_ENABLED !== 'false',
    pollIntervalMs:
      Number.isFinite(interval) && interval >= 1_000
        ? interval
        : DEFAULT_POLL_INTERVAL_MS,
  };
}
