import { describe, expect, it } from 'vitest';

import { validateFullName } from '../../modules/auth/validators/full-name.validator.js';
import { validateNationalId } from '../../modules/auth/validators/national-id.validator.js';
import { DEMO_PASSENGERS, DEMO_TRAVELLER } from './demo-traveller.js';
import {
  MAX_LOAD_TRAVELLERS,
  PASSENGERS_PER_TRAVELLER,
  loadTravellers,
} from './load-travellers.js';

/**
 * A collision here does not fail the seed loudly: `ON CONFLICT DO NOTHING`
 * would silently drop the duplicate and the load run would quietly hold seats
 * with fewer travellers than it reports. The uniqueness checks matter.
 */
describe('load travellers', () => {
  const travellers = loadTravellers(500);

  it('gives every traveller three passengers', () => {
    expect(travellers).toHaveLength(500);
    for (const traveller of travellers) {
      expect(traveller.passengers).toHaveLength(PASSENGERS_PER_TRAVELLER);
    }
  });

  // A digit in a name passes the seed and fails every hold with
  // INVALID_FULL_NAME, which is how the first load run was lost.
  it('names everyone the way validateFullName demands', () => {
    for (const traveller of travellers) {
      expect(validateFullName(traveller.fullName).valid).toBe(true);
      for (const passenger of traveller.passengers) {
        expect(validateFullName(passenger.fullName).valid).toBe(true);
      }
    }
  });

  it('invents National IDs that pass BR-11 validation', () => {
    for (const traveller of [travellers[0], travellers[499]]) {
      expect(validateNationalId(traveller.nationalId).valid).toBe(true);
      for (const passenger of traveller.passengers) {
        expect(validateNationalId(passenger.nationalId).valid).toBe(true);
      }
    }
  });

  it('keeps every unique-indexed column distinct', () => {
    const all = travellers.flatMap((traveller) => [
      traveller,
      ...traveller.passengers,
    ]);
    for (const field of ['id', 'nationalId'] as const) {
      const seen = new Set(all.map((row) => (row as never)[field]));
      expect(seen.size).toBe(all.length);
    }
    expect(new Set(travellers.map((t) => t.email)).size).toBe(500);
    expect(new Set(travellers.map((t) => t.phoneNumber)).size).toBe(500);
  });

  it('never reuses the demo traveller rows', () => {
    const demo = new Set<string>([
      DEMO_TRAVELLER.id,
      DEMO_TRAVELLER.email,
      DEMO_TRAVELLER.phoneNumber,
      DEMO_TRAVELLER.nationalId,
      ...DEMO_PASSENGERS.flatMap((p) => [p.id, p.nationalId]),
    ]);
    for (const traveller of travellers) {
      expect(demo.has(traveller.id)).toBe(false);
      expect(demo.has(traveller.email)).toBe(false);
      expect(demo.has(traveller.phoneNumber)).toBe(false);
      expect(demo.has(traveller.nationalId)).toBe(false);
      for (const passenger of traveller.passengers) {
        expect(demo.has(passenger.id)).toBe(false);
        expect(demo.has(passenger.nationalId)).toBe(false);
      }
    }
  });

  it('refuses a count the serial ranges cannot hold', () => {
    expect(() => loadTravellers(0)).toThrow(/1\.\./);
    expect(() => loadTravellers(MAX_LOAD_TRAVELLERS + 1)).toThrow(/1\.\./);
  });
});
