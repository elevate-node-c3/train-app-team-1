/** Keep the staff seed's environment access in config. */
export function seedEnvironment(): NodeJS.ProcessEnv {
  return process.env;
}

export const LOAD_TRAVELLER_PASSWORD_ENV = 'LOAD_TRAVELLER_PASSWORD';
export const LOAD_TRAVELLER_DEV_PASSWORD = 'Loadtest!Dev123';
const DEFAULT_LOAD_TRAVELLERS = 400;

/** One password for every load traveller; they are synthetic by design. */
export function loadTravellerPassword(
  env: NodeJS.ProcessEnv = seedEnvironment(),
): string {
  const configured = env[LOAD_TRAVELLER_PASSWORD_ENV];
  if (configured && configured.length > 0) return configured;

  if (env.NODE_ENV === 'production') {
    throw new Error(
      `Missing ${LOAD_TRAVELLER_PASSWORD_ENV}: refusing to seed load travellers in production`,
    );
  }
  return LOAD_TRAVELLER_DEV_PASSWORD;
}

export function loadTravellerCount(
  env: NodeJS.ProcessEnv = seedEnvironment(),
): number {
  const configured = Number(env.LOAD_TRAVELLERS);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_LOAD_TRAVELLERS;
}
