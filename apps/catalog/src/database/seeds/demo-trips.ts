import { addCivilDays, cairoToday } from '@app/contracts';
import { DataSource } from 'typeorm';

import { seedDatabaseUrlFromEnv } from '../../config/database-settings.js';
import { insertDatedTrips } from './today-trips.js';

/**
 * Trips that belong to the demo alone.
 *
 * The journey in `scripts/demo-journey.ts` cancels the trip it books, and
 * `status = 'cancelled'` is not something an idempotent seed can take back. If
 * it spent the shared fixture's trip, a second run would find nothing bookable
 * and every search assertion in the test suite would be looking at a cancelled
 * service.
 *
 * So the demo gets its own days, well clear of the fixture's, and its own
 * block of row ids. It reuses the main line's train, timetable and fares —
 * those are date-independent and a trip without a fare is unsellable — but no
 * row it writes is one anything else reads.
 */

const CATALOG_DATABASE_URL = seedDatabaseUrlFromEnv();

/**
 * Ten days out, which the fixture never uses: it seeds day three, the two
 * filter-pair trips on the same day, and a return leg on day five.
 */
export const DEMO_FIRST_DAY = 10;

/** One per run, so a demo can be shown six times before the stack is reset. */
export const DEMO_DAYS = 6;

/**
 * Far above the fixture's day numbers, which namespace the row ids. The
 * fixture uses 1; `insertDatedTrips` spaces stop ids ten apart per day, so
 * starting at 50 leaves room for forty more fixture days before they could
 * ever meet.
 */
const DEMO_DAY_NUMBER_BASE = 50;

export interface DemoTripDates {
  /** Every date the demo may use, earliest first. */
  dates: string[];
}

export async function seedDemoTrips(): Promise<DemoTripDates> {
  const source = new DataSource({
    type: 'postgres',
    url: CATALOG_DATABASE_URL,
    synchronize: false,
    extra: { connectionTimeoutMillis: 5000 },
  });
  await source.initialize();

  const today = cairoToday(new Date());
  const dates: string[] = [];

  try {
    for (let day = 0; day < DEMO_DAYS; day += 1) {
      const serviceDate = addCivilDays(today, DEMO_FIRST_DAY + day);
      // The network itself is the fixture's, and already seeded; this adds
      // only the dated service and its stops.
      await insertDatedTrips(source, serviceDate, DEMO_DAY_NUMBER_BASE + day);
      dates.push(serviceDate);
    }

    return { dates };
  } finally {
    await source.destroy();
  }
}
