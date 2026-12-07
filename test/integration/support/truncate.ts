import type { DataSource } from 'typeorm';

/**
 * Runs a TRUNCATE with a bounded wait for its lock.
 *
 * `TRUNCATE` needs ACCESS EXCLUSIVE on every table at once, so a single open
 * transaction from a *running* service blocks it. That alone would be a slow
 * test; what makes it worse is that a queued ACCESS EXCLUSIVE request also
 * blocks every lock request behind it, so the service that was merely busy
 * then stops entirely. The tier and the stack wait on each other, and the only
 * symptom is a hook that never returns — ten minutes of nothing, with the
 * payment service wedged behind it until someone cancels the statement by hand.
 *
 * So the wait is bounded. Five seconds is far longer than an idle database
 * needs and far shorter than a reviewer's patience, and the refusal names the
 * actual cause: the application services are still up.
 *
 * The statement is passed in whole rather than built here, because CASCADE is
 * not the same everywhere and a helper that added it would quietly empty
 * tables a spec never named.
 */
const LOCK_TIMEOUT_MS = 5_000;

/** The app services; infrastructure stays up because the tier needs it. */
const APP_SERVICES =
  'gateway identity catalog inventory booking payment notification';

export async function truncateBounded(
  source: DataSource,
  service: string,
  sql: string,
): Promise<void> {
  try {
    // SET LOCAL, so the timeout dies with the transaction rather than riding
    // the pooled connection into someone else's query.
    await source.transaction(async (manager) => {
      await manager.query(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`);
      await manager.query(sql);
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/lock timeout/i.test(message)) throw error;

    throw new Error(
      [
        `Timed out after ${LOCK_TIMEOUT_MS}ms waiting for a lock on ${service}'s tables.`,
        '',
        'Something else is holding a transaction open on them — almost always',
        'the running service itself, which polls its outbox and its workers',
        'continuously. The integration tier needs Postgres and Redis, but the',
        'application services must be stopped:',
        '',
        `  docker compose stop ${APP_SERVICES}`,
        '  docker compose up -d postgres redis',
        '',
        'Bring them back with `docker compose up -d` when the tier finishes.',
      ].join('\n'),
    );
  }
}
