import { Socket } from 'node:net';

/**
 * Refuses to run the integration tier while the application services are up.
 *
 * The tier owns these databases: it empties each service's tables between
 * tests, constructs the workers itself, and asserts exact counts. A running
 * service breaks all three. Its refund worker drains the same `refund_attempt`
 * rows the test is counting, so the fan-out spec fails on a different number
 * every run — 355 where it wanted 394 — and its open transactions block the
 * table cleanup, which then blocks the service in turn.
 *
 * Both symptoms look like flakiness rather than a missing prerequisite, which
 * is why this is a refusal and not a line in the README. The gateway is the one
 * service that publishes a host port, so one probe answers for all seven.
 */
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT ?? '3000');

const APP_SERVICES =
  'gateway identity catalog inventory booking payment notification';

async function answers(port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = new Socket();
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    socket.connect(port, '127.0.0.1', () => done(true));
  });
}

export default async function setup(): Promise<void> {
  if (process.env.ALLOW_RUNNING_SERVICES === 'true') return;
  if (!(await answers(GATEWAY_PORT))) return;

  throw new Error(
    [
      `The gateway is answering on port ${GATEWAY_PORT}, so the application services are running.`,
      '',
      'The integration tier owns these databases and the workers that drive',
      'them. A live service competes for the same rows, which fails as a wrong',
      'count or a test that never finishes rather than as anything obvious.',
      '',
      `  docker compose stop ${APP_SERVICES}`,
      '  docker compose up -d postgres redis',
      '  npm run test:int',
      '',
      'Then `docker compose up -d` to bring them back.',
      '',
      'ALLOW_RUNNING_SERVICES=true skips this check, for the specs that do not',
      'share a database with a running service.',
    ].join('\n'),
  );
}
