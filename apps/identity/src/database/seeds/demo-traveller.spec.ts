import { describe, expect, it } from 'vitest';
import { validateNationalId } from '../../modules/auth/validators/national-id.validator.js';
import { normalizePhone } from '../../modules/auth/validators/phone.validator.js';
import { DEMO_PASSENGERS, DEMO_TRAVELLER } from './demo-traveller.js';

describe('demo traveller seed data', () => {
  it('invents National IDs the validator accepts (BR-11)', () => {
    for (const passenger of DEMO_PASSENGERS) {
      const result = validateNationalId(passenger.nationalId);
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  it("gives the account the self passenger's National ID", () => {
    const self = DEMO_PASSENGERS.filter((passenger) => passenger.isSelf);
    expect(self).toHaveLength(1);
    expect(self[0].nationalId).toBe(DEMO_TRAVELLER.nationalId);
  });

  it('keeps every National ID distinct, since each is uniquely indexed', () => {
    const ids = DEMO_PASSENGERS.map((passenger) => passenger.nationalId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stores the phone in the canonical form the validator produces', () => {
    const result = normalizePhone(DEMO_TRAVELLER.phoneNumber);
    expect(result.valid).toBe(true);
    expect(result.normalized).toBe(DEMO_TRAVELLER.phoneNumber);
  });
});
