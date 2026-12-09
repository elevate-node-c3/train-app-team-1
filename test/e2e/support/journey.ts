import { randomUUID } from 'node:crypto';
import { addCivilDays, cairoToday } from '@app/contracts';
import {
  DEFAULT_PASSWORD,
  GATEWAY_URL,
  signUp,
  waitForEmailCode,
} from './stack.js';

/**
 * Drives a traveller to a held booking through the gateway, which is what the
 * resilience drill and the observability assertions need: a real journey that
 * crosses every service rather than a single request.
 */

const API = `${GATEWAY_URL}/api/v1`;

/** The seeded network and the trip the seed publishes to inventory. */
export const SEEDED = {
  alexandria: '00000003-0000-4000-8000-000000000001',
  ramsis: '00000003-0000-4000-8000-000000000004',
  firstClass: '00000005-0000-4000-8000-000000000001',
} as const;

export interface Traveller {
  email: string;
  accessToken: string;
  passengerId: string;
  /** The values AC-4 forbids in telemetry, kept so a test can look for them. */
  secrets: {
    email: string;
    nationalId: string;
    passengerNationalId: string;
    phoneNumber: string;
    verificationCode: string;
  };
}

async function call(
  path: string,
  init: RequestInit & { token?: string; correlationId?: string } = {},
): Promise<{ status: number; body: any; correlationId: string }> {
  const correlationId = init.correlationId ?? `e2e-${randomUUID()}`;
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'accept-language': 'en',
      'x-correlation-id': correlationId,
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const body = await response.json().catch(() => null);
  return {
    status: response.status,
    body,
    correlationId: body?.correlationId ?? correlationId,
  };
}

export { call };

/** A verified traveller with a completed profile and one passenger. */
export async function createTraveller(): Promise<Traveller> {
  const email = `drill-${randomUUID()}@example.com`;
  const created = await signUp(email, 'en');
  if (created.status >= 400) {
    throw new Error(`sign-up failed: ${JSON.stringify(created.body)}`);
  }

  const code = await waitForEmailCode(email, 'Your Train verification code');
  await call('/auth/verify-email', {
    method: 'POST',
    body: JSON.stringify({ email, code }),
  });

  const token = await signIn(email);

  // A unique National ID and phone per traveller: both are unique per account.
  const nationalId = uniqueNationalId();
  const phoneNumber = uniquePhone();
  const profile = await call('/profile/complete', {
    method: 'POST',
    token,
    body: JSON.stringify({
      fullName: 'Drill Traveller',
      phoneNumber,
      nationalId,
      profileType: 'Regular',
      nationality: 'Egyptian',
    }),
  });
  if (profile.status >= 400) {
    throw new Error(`profile failed: ${JSON.stringify(profile.body)}`);
  }

  const passengerNationalId = uniqueNationalId();
  const passenger = await call('/passengers', {
    method: 'POST',
    token,
    body: JSON.stringify({
      fullName: 'Mona Hussein',
      nationalId: passengerNationalId,
      profileType: 'Regular',
    }),
  });
  if (passenger.status >= 400) {
    throw new Error(`passenger failed: ${JSON.stringify(passenger.body)}`);
  }

  // Read the id back rather than guess where the create response puts it.
  const listed = await call('/passengers', { token });
  const listedPassenger = (listed.body?.data?.passengers ?? []).find(
    (candidate: { nationalId?: string }) =>
      candidate.nationalId === passengerNationalId,
  );
  if (!listedPassenger?.id) {
    throw new Error(`passenger not listed: ${JSON.stringify(listed.body)}`);
  }

  // The token's claims are read for profile completeness, so take a fresh one.
  return {
    email,
    accessToken: await signIn(email),
    passengerId: listedPassenger.id,
    secrets: {
      email,
      nationalId,
      passengerNationalId,
      phoneNumber,
      verificationCode: code,
    },
  };
}

export async function signIn(
  email: string,
  password = DEFAULT_PASSWORD,
): Promise<string> {
  const response = await call('/auth/sign-in', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  const token = response.body?.data?.tokens?.accessToken;
  if (!token) {
    throw new Error(`sign-in failed: ${JSON.stringify(response.body)}`);
  }
  return token;
}

/**
 * Structurally valid and belongs to nobody (BR-11): century 2, a real past
 * birth date, a known governorate, and a serial that was never issued.
 */
export function uniqueNationalId(): string {
  const serial = String(Math.floor(Math.random() * 10_000)).padStart(4, '0');
  return `288041201${serial}1`;
}

/** A phone is unique per account, so each traveller needs its own. */
export function uniquePhone(): string {
  const tail = String(Math.floor(Math.random() * 100_000_000)).padStart(8, '0');
  return `010${tail}`;
}

export async function searchTrips(
  token: string,
  departureDate: string,
  correlationId?: string,
): Promise<{ status: number; body: any; correlationId: string }> {
  return call(
    `/trips/search?from=${SEEDED.alexandria}&to=${SEEDED.ramsis}` +
      `&departureDate=${departureDate}&travelClassId=${SEEDED.firstClass}`,
    { token, correlationId },
  );
}

/**
 * Three days out is where the seed puts its trips — counted in Cairo, because
 * that is what the seed counts in (`today-trips.ts` uses `cairoToday`).
 *
 * Doing this in UTC is wrong for two hours every night: at 22:10 UTC it is
 * already tomorrow in Cairo, so UTC+3 names the day before the seed's, the
 * search comes back empty, and it reads as a missing seed rather than a date
 * bug.
 */
export function seededDepartureDate(): string {
  return addCivilDays(cairoToday(new Date()), 3);
}

export interface HeldBooking {
  bookingReference: string;
  correlationId: string;
  tripId: string;
}

/** Search, then hold seats. The saga past payment needs Stripe and is not driven here. */
export async function bookUpToHold(
  traveller: Traveller,
  correlationId?: string,
): Promise<HeldBooking> {
  const date = seededDepartureDate();
  const search = await searchTrips(traveller.accessToken, date, correlationId);
  const tripId = search.body?.data?.trips?.[0]?.tripId;
  if (!tripId) {
    throw new Error(`no trip on ${date}: ${JSON.stringify(search.body)}`);
  }

  const booked = await call('/bookings', {
    method: 'POST',
    token: traveller.accessToken,
    correlationId,
    headers: { 'idempotency-key': randomUUID() },
    body: JSON.stringify({
      tripId,
      travelClassId: SEEDED.firstClass,
      originStationId: SEEDED.alexandria,
      destinationStationId: SEEDED.ramsis,
      passengerIds: [traveller.passengerId],
    }),
  });

  const bookingReference = booked.body?.data?.bookingReference;
  if (!bookingReference) {
    throw new Error(`booking failed: ${JSON.stringify(booked.body)}`);
  }
  return { bookingReference, correlationId: booked.correlationId, tripId };
}
