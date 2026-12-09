import { addCivilDays, BOOKING_WINDOW_DAYS, cairoToday } from '@app/contracts';
import { DataSource } from 'typeorm';

import { seedDatabaseUrlFromEnv } from '../../config/database-settings.js';
import type { TrainCoachCompositionSnapshotItem } from '../../modules/trips/entities/dated-trip.entity.js';
import {
  e2eUuid,
  insert,
  insertDatedTrips,
  MAIN_LINE_COMPOSITION,
} from './today-trips.js';

/**
 * The three trips the go-live story needs a reviewer to be able to see without
 * booking anything first (TA-117): a popular weekend service down to its last
 * few seats, a service an operator has already delayed, and one an operator has
 * already called off.
 *
 * Only catalog's own rows are written. The rest of Ahmed's story — his tickets,
 * his refunds, his inbox — is produced by `npm run demo` through the public
 * API, because hand-writing a ticket and its refund across booking, payment and
 * inventory would be re-implementing the confirmation saga in SQL and would be
 * the manual database edit this story forbids.
 */

const CATALOG_DATABASE_URL = seedDatabaseUrlFromEnv();

/**
 * Clear of the search fixture's day 1 and the demo's 50-55, and far enough
 * below 80 that neither can grow into it.
 */
const STORY_DAY_NUMBER_BASE = 70;

/** Its own layout row, so `coach_layout` agrees with the snapshot. */
const SMALL_LAYOUT = {
  id: e2eUuid(97, 1),
  layoutName: 'first-2-2-2-nearly-sold-out',
  rows: [1, 2].map((rowNumber) => ({
    rowNumber,
    leftSeats: [`L${rowNumber}-1`, `L${rowNumber}-2`],
    rightSeats: [`R${rowNumber}-1`, `R${rowNumber}-2`],
  })),
};

/**
 * Eight seats rather than 170, which is how a weekend service down to its last
 * few seats is seeded without inventing occupations that no ticket backs.
 */
export const NEARLY_SOLD_OUT: TrainCoachCompositionSnapshotItem[] = [
  {
    ...MAIN_LINE_COMPOSITION[0],
    position: 1,
    coachNumber: 5,
    coachLayout: SMALL_LAYOUT,
  },
];

export interface StoryTripDates {
  /** The weekend service with its last eight seats. */
  nearlySoldOut: string;
  /** Already 45 minutes late. */
  delayed: string;
  /** Already called off. */
  cancelled: string;
}

/**
 * Egypt's weekend is Friday and Saturday. `Date.getUTCDay` on a civil date
 * string is safe here: the string names the day, so no zone is involved.
 */
function nextFridayFrom(civilDate: string): string {
  const weekday = new Date(`${civilDate}T00:00:00Z`).getUTCDay();
  // 5 is Friday; today counts only if the whole story still fits the window.
  const ahead = (5 - weekday + 7) % 7;
  return addCivilDays(civilDate, ahead === 0 ? 7 : ahead);
}

/**
 * The three dates, from one civil date. Pure, because "which weekend" is the
 * part that can be wrong on a day nobody runs the seed on.
 */
export function storyTripDates(today: string): StoryTripDates {
  const friday = nextFridayFrom(today);
  const dates: StoryTripDates = {
    nearlySoldOut: friday,
    delayed: addCivilDays(friday, 1),
    cancelled: addCivilDays(friday, 2),
  };

  // Every date must stay inside the 30-day booking window (BR-16), or the
  // story seeds a trip nobody can search for.
  const lastOffset =
    (new Date(`${dates.cancelled}T00:00:00Z`).getTime() -
      new Date(`${today}T00:00:00Z`).getTime()) /
    86_400_000;
  if (lastOffset >= BOOKING_WINDOW_DAYS) {
    throw new Error(
      `the story's last trip is ${lastOffset} days out, past the ${BOOKING_WINDOW_DAYS}-day window`,
    );
  }

  return dates;
}

export async function seedStoryTrips(): Promise<StoryTripDates> {
  const dates = storyTripDates(cairoToday(new Date()));

  const source = new DataSource({
    type: 'postgres',
    url: CATALOG_DATABASE_URL,
    synchronize: false,
    extra: { connectionTimeoutMillis: 5000 },
  });
  await source.initialize();

  try {
    await insert(
      source,
      'coach_layout',
      ['id', 'layout_name', 'rows'],
      [[SMALL_LAYOUT.id, SMALL_LAYOUT.layoutName, JSON.stringify(SMALL_LAYOUT.rows)]],
    );

    await insertDatedTrips(source, dates.nearlySoldOut, STORY_DAY_NUMBER_BASE, {
      composition: NEARLY_SOLD_OUT,
    });
    await insertDatedTrips(source, dates.delayed, STORY_DAY_NUMBER_BASE + 1, {
      delayMinutes: 45,
    });
    await insertDatedTrips(source, dates.cancelled, STORY_DAY_NUMBER_BASE + 2, {
      status: 'cancelled',
    });

    return dates;
  } finally {
    await source.destroy();
  }
}
