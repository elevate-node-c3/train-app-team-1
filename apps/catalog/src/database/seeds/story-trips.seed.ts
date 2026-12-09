/**
 * The go-live story's three trips (TA-117). Idempotent: fixed row ids and
 * ignored conflicts, so a rerun leaves a spent trip spent.
 */
import { seedStoryTrips } from './story-trips.js';

async function main(): Promise<void> {
  const dates = await seedStoryTrips();

  process.stdout.write(
    [
      'Seeded the story trips on the next weekend inside the booking window:',
      `  nearly sold out (8 seats, coach 5)  ${dates.nearlySoldOut}`,
      `  delayed by 45 minutes               ${dates.delayed}`,
      `  cancelled by the operator           ${dates.cancelled}`,
      '',
      "Ahmed's tickets, refunds and inbox come from `npm run demo`.",
    ].join('\n') + '\n',
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Failed to seed the story trips: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
  process.exitCode = 1;
});
