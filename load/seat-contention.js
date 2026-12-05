/**
 * TA-117 seat contention: hundreds of virtual users try to hold the last seats
 * of one popular trip at the same instant, as singles and as groups, on
 * overlapping and on touching segments (BR-23).
 *
 * The run only produces the traffic. The guarantee is checked afterwards, by
 * `npm run load:invariant` against inventory's database — an API that reports
 * its own correctness proves nothing.
 *
 * Capacity is drained by the run itself rather than pre-drained by the seed:
 * 400 users asking for one to three of ~170 first-class seats exhausts them
 * well inside the run, so every later request is a genuine loser.
 *
 * shortcut: no pre-drained near-sold-out seed trip, so the first ~170 requests
 * are uncontended warm-up; add one when the seed slice lands.
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const GATEWAY_URL = __ENV.GATEWAY_URL || 'http://localhost:3000';
const API = `${GATEWAY_URL}/api/v1`;
const TRAVELLERS = JSON.parse(open('./travellers.json'));

/** The e2e network seed: alexandria 1, tanta 2, banha 3, ramsis 4, giza 5, aswan 7. */
const STATIONS = {
  alexandria: '00000003-0000-4000-8000-000000000001',
  tanta: '00000003-0000-4000-8000-000000000002',
  ramsis: '00000003-0000-4000-8000-000000000004',
  giza: '00000003-0000-4000-8000-000000000005',
  aswan: '00000003-0000-4000-8000-000000000007',
};
const FIRST_CLASS = '00000005-0000-4000-8000-000000000001';

/**
 * Three shapes that all overlap [1,4), so every one of them contends for the
 * same seats: a short ride, the whole line, and one that starts and ends
 * between the two.
 *
 * Only pairs with a fare on this train can be held at all — a pair without one
 * is refused SALES_CLOSED before inventory ever sees it.
 *
 * shortcut: no touching-but-not-overlapping pair has a fare on the seeded
 * train, so BR-23's "touching segments do not conflict" case is not exercised
 * here; add a Ramsis -> Aswan fare to the catalog seed and a fourth shape.
 */
const SEGMENTS = [
  { name: 'short', from: STATIONS.alexandria, to: STATIONS.ramsis },
  { name: 'whole-line', from: STATIONS.alexandria, to: STATIONS.aswan },
  { name: 'inner', from: STATIONS.tanta, to: STATIONS.giza },
];

/** The codes a loser is documented to receive. Anything else is a defect. */
const SEAT_TAKEN_CODES = [
  'SEAT_TAKEN',
  'SEAT_ALREADY_TAKEN',
  'INSUFFICIENT_SEATS',
];

const held = new Counter('holds_won');
const lostToSeatTaken = new Counter('holds_lost_seat_taken');
const passengerAlreadyBooked = new Counter('holds_passenger_overlap');
const refusedForAnotherReason = new Counter('holds_refused_other');
const brokeTheServer = new Counter('holds_server_error');
const rateLimited = new Counter('holds_rate_limited');
const holdDuration = new Trend('hold_duration', true);

export const options = {
  scenarios: {
    herd: {
      executor: 'per-vu-iterations',
      vus: Number(__ENV.LOAD_VUS || 400),
      iterations: 1,
      maxDuration: '3m',
    },
  },
  thresholds: {
    // The targets in load/targets.md, enforced.
    holds_server_error: ['count==0'],
    holds_refused_other: ['count==0'],
    holds_rate_limited: ['count==0'],
    hold_duration: ['p(95)<2000', 'p(99)<4000'],
  },
};

/** Find the seeded trip. Offsets cover a machine whose timezone is not Cairo. */
export function setup() {
  const traveller = TRAVELLERS[0];
  const headers = {
    authorization: `Bearer ${traveller.accessToken}`,
    'accept-language': 'en',
  };

  for (const offset of [3, 2, 4]) {
    const date = new Date(Date.now() + offset * 86400000)
      .toISOString()
      .slice(0, 10);
    const url =
      `${API}/trips/search?from=${STATIONS.alexandria}&to=${STATIONS.ramsis}` +
      `&departureDate=${date}&travelClassId=${FIRST_CLASS}`;
    const body = http.get(url, { headers }).json();
    const trip = body && body.data && body.data.trips && body.data.trips[0];
    if (trip) return { tripId: trip.tripId, date };
  }

  throw new Error('no seeded trip found three days out; run the seeder first');
}

export default function (setupData) {
  const traveller = TRAVELLERS[(__VU - 1) % TRAVELLERS.length];
  const segment = SEGMENTS[__VU % SEGMENTS.length];
  // 1, 2 or 3 passengers, so singles and groups contend together.
  const groupSize = (__VU % 3) + 1;

  const response = http.post(
    `${API}/bookings`,
    JSON.stringify({
      tripId: setupData.tripId,
      travelClassId: FIRST_CLASS,
      originStationId: segment.from,
      destinationStationId: segment.to,
      passengerIds: traveller.passengerIds.slice(0, groupSize),
    }),
    {
      headers: {
        'content-type': 'application/json',
        'accept-language': 'en',
        authorization: `Bearer ${traveller.accessToken}`,
        // BookingRequestGuard refuses anything that is not a UUID.
        'idempotency-key': crypto.randomUUID(),
      },
      tags: { segment: segment.name, groupSize: String(groupSize) },
    },
  );

  holdDuration.add(response.timings.duration, { segment: segment.name });

  const body = response.json();
  const code = (body && body.error && body.error.code) || null;

  if (response.status === 201) {
    held.add(1, { segment: segment.name });
  } else if (response.status === 409 && SEAT_TAKEN_CODES.includes(code)) {
    lostToSeatTaken.add(1, { segment: segment.name });
  } else if (response.status === 409 && code === 'PASSENGER_ALREADY_BOOKED') {
    // Correct, and expected on a rerun inside the hold TTL: this traveller's
    // passenger still holds a seat over the same stretch of line, so the
    // passenger-overlap rule answers before seat contention can.
    passengerAlreadyBooked.add(1, { segment: segment.name });
  } else if (response.status === 429) {
    rateLimited.add(1, { segment: segment.name });
  } else if (response.status >= 500 || response.status === 0) {
    brokeTheServer.add(1, { segment: segment.name });
  } else {
    refusedForAnotherReason.add(1, { segment: segment.name, code: code });
    // Tags do not reach the summary unless a threshold names them, and an
    // undocumented refusal is exactly what the report has to name.
    console.warn(
      `refused ${response.status} ${code} on ${segment.name} (${groupSize} passenger(s))`,
    );
  }

  check(response, {
    'held, or refused with a documented code': () =>
      response.status === 201 ||
      (response.status === 409 &&
        (SEAT_TAKEN_CODES.includes(code) ||
          code === 'PASSENGER_ALREADY_BOOKED')),
  });
}
