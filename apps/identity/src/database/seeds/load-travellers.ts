/**
 * Synthetic travellers for the k6 load runs (TA-117).
 *
 * The gateway's rate limits make provisioning hundreds of travellers over HTTP
 * impossible: `complete-profile` and `add-passenger` carry no email, so their
 * bucket key is the caller's IP alone and the whole run shares one budget of
 * five profiles a minute. Sign-in does carry the email, so the load harness
 * seeds the accounts here and signs in over the real gateway afterwards.
 *
 * Every National ID is invented and belongs to nobody (BR-11): century 2, a
 * real past birth date, Cairo's governorate code, and a serial that was never
 * issued. Account serials and passenger serials come from separate ranges so
 * no two rows can collide.
 */

/** Three per traveller, so a hold can ask for a group of one, two or three. */
export const PASSENGERS_PER_TRAVELLER = 3;

/** Passenger serials are 10000 + i * 3 + k, which must stay five digits. */
export const MAX_LOAD_TRAVELLERS = 5000;

/**
 * No index in the name: `validateFullName` takes two or more words of Arabic
 * or Latin letters only, so a digit makes the whole hold fail with
 * INVALID_FULL_NAME when identity reads the passenger back. Names need not be
 * unique — the National ID carries that.
 */
const TRAVELLER_NAME = 'Load Traveller';
const PASSENGER_NAME = 'Load Passenger';

export interface LoadPassenger {
  id: string;
  fullName: string;
  nationalId: string;
}

export interface LoadTraveller {
  id: string;
  email: string;
  phoneNumber: string;
  nationalId: string;
  fullName: string;
  passengers: LoadPassenger[];
}

/** Century 2, 1988-04-12, Cairo (01), then a five-digit serial: 14 digits. */
function nationalId(serial: number): string {
  return `288041201${String(serial).padStart(5, '0')}`;
}

function travellerUuid(index: number): string {
  return `00000000-0000-4000-8000-1${index.toString(16).padStart(11, '0')}`;
}

function passengerUuid(index: number, slot: number): string {
  return `00000000-0000-4000-8000-2${slot}${index.toString(16).padStart(10, '0')}`;
}

export function loadTravellers(count: number): LoadTraveller[] {
  if (!Number.isInteger(count) || count < 1 || count > MAX_LOAD_TRAVELLERS) {
    throw new Error(
      `load travellers must be an integer in 1..${MAX_LOAD_TRAVELLERS}, got ${count}`,
    );
  }

  return Array.from({ length: count }, (_unused, index) => ({
    id: travellerUuid(index),
    email: `load-${index}@train.local`,
    phoneNumber: `010${90_000_000 + index}`,
    nationalId: nationalId(90_000 + index),
    fullName: TRAVELLER_NAME,
    passengers: Array.from(
      { length: PASSENGERS_PER_TRAVELLER },
      (_slot, slot) => ({
        id: passengerUuid(index, slot),
        fullName: PASSENGER_NAME,
        nationalId: nationalId(
          10_000 + index * PASSENGERS_PER_TRAVELLER + slot,
        ),
      }),
    ),
  }));
}
