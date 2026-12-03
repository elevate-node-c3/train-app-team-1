export type PushSimulatorMode = 'deliver' | 'fail' | 'reject';

/**
 * The simulated provider's mode. `fail` is a provider outage and `reject` is a
 * dead token; both exist so those paths are exercised rather than assumed,
 * including "the push provider rejects every token for an hour".
 */
export function pushSimulatorMode(): PushSimulatorMode {
  const configured = process.env.PUSH_SIMULATOR_MODE?.trim();
  return configured === 'fail' || configured === 'reject'
    ? configured
    : 'deliver';
}
