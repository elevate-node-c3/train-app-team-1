import { addCivilDays, BOOKING_WINDOW_DAYS } from '@app/contracts';
import { describe, expect, it } from 'vitest';

import { NEARLY_SOLD_OUT, storyTripDates } from './story-trips.js';

/** Egypt's weekend is Friday and Saturday; 5 is Friday. */
const weekdayOf = (civilDate: string) =>
  new Date(`${civilDate}T00:00:00Z`).getUTCDay();

describe('the go-live story trips (TA-117)', () => {
  // A whole week, so the answer cannot be right only on the day it was written.
  const week = Array.from({ length: 7 }, (_, day) =>
    addCivilDays('2026-12-07', day),
  );

  it('always starts on a Friday', () => {
    for (const today of week) {
      expect(weekdayOf(storyTripDates(today).nearlySoldOut)).toBe(5);
    }
  });

  it('never seeds the weekend that is already here', () => {
    for (const today of week) {
      expect(storyTripDates(today).nearlySoldOut > today).toBe(true);
    }
  });

  it('keeps every trip inside the 30-day booking window (BR-16)', () => {
    for (const today of week) {
      const { cancelled } = storyTripDates(today);
      expect(cancelled < addCivilDays(today, BOOKING_WINDOW_DAYS)).toBe(true);
    }
  });

  it('gives the weekend trip few enough seats to read as nearly sold out', () => {
    const seats = NEARLY_SOLD_OUT.reduce(
      (total, coach) =>
        total +
        coach.coachLayout.rows.reduce(
          (rowTotal, row) =>
            rowTotal + row.leftSeats.length + row.rightSeats.length,
          0,
        ),
      0,
    );

    expect(seats).toBeLessThan(16);
    expect(seats).toBeGreaterThan(3);
  });

  it('names seats uniquely, since inventory keys occupations on them', () => {
    const names = NEARLY_SOLD_OUT.flatMap((coach) =>
      coach.coachLayout.rows.flatMap((row) => [
        ...row.leftSeats,
        ...row.rightSeats,
      ]),
    );

    expect(new Set(names).size).toBe(names.length);
  });
});
